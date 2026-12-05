# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 Pavan Kumar Kaushik. Part of gantumoote, https://github.com/pvnkmrksk/gantumoote (see NOTICE).
"""Sign in locally or fetch a batch of OpenHaystack tags using the saved session."""

import argparse
import getpass
import json
import logging
import math
import os
import queue
import re
import subprocess
import sys
import threading
import time
import uuid

from .settings import DATA, PRIVATE

SESSION = PRIVATE / "apple-session.json"
IDENTITY = PRIVATE / "apple-identity"
MACHOADI = DATA / "os-findmy-e/tools/machoadi"
FINDMY = DATA / "FindMy.py"
COREADI = DATA / "CoreADI.x86_64"


class AppleLoginRequired(Exception):
    pass


class AppleSetupRequired(AppleLoginRequired):
    pass


class AppleSessionMissing(AppleLoginRequired):
    pass


class AppleIdentityMismatch(AppleLoginRequired):
    pass


def prepare_imports():
    if not COREADI.is_file() or not (MACHOADI / "provider.py").is_file() or not (FINDMY / "findmy").is_dir():
        raise AppleSetupRequired()
    os.environ["COREADI_PATH"] = str(COREADI)
    sys.path[:0] = [str(path) for path in (FINDMY, MACHOADI) if str(path) not in sys.path]


def apple_account(state=None):
    from findmy import AppleAccount
    from provider import MacAnisetteProvider

    if not (IDENTITY / "identity.json").is_file() and state is None:
        subprocess.run(
            [sys.executable, str(MACHOADI / "mac_anisette.py"), "provision", "--state", str(IDENTITY)],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=180,
        )
    provider = MacAnisetteProvider(IDENTITY)
    identity = provider.identity_json
    if state is not None:
        if state["account"].get("password"):
            raise AppleLoginRequired()
        if state["ids"]["devid"] != identity["device_id"]:
            raise AppleIdentityMismatch()
        return AppleAccount(provider, state_info=state, timeout=45)

    account = AppleAccount(
        provider,
        uid=identity["local_user_uuid"],
        devid=identity["device_id"],
        timeout=45,
    )
    request = account._asyncacc._gsa_request

    async def compatible_request(parameters):
        response = await request(parameters)
        status = response.get("Status", {})
        # Some Apple responses omit the challenge name for a trusted-device login.
        if parameters.get("o") == "complete" and status.get("hsc") == 409 and not status.get("au"):
            status["au"] = "trustedDeviceSecondaryAuth"
        return response

    account._asyncacc._gsa_request = compatible_request
    return account


def authenticate(email, password, verify):
    prepare_imports()
    from findmy import LoginState
    from findmy.errors import AppleServiceUnavailableError
    from login_store import save

    account = apple_account()
    try:
        try:
            state = account.login(email, password)
        finally:
            del password
        if state == LoginState.REQUIRE_2FA:
            try:
                account.td_2fa_request()
                prompt_sent = True
            except AppleServiceUnavailableError:
                raise
            except Exception:
                prompt_sent = False
            account.td_2fa_submit(verify(prompt_sent))
        if account.login_state != LoginState.LOGGED_IN:
            raise AppleLoginRequired()
        SESSION.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        save(account._asyncacc, SESSION, keep_password=False)
        SESSION.chmod(0o600)
    finally:
        try:
            account._evt_loop.run_until_complete(account.close())
        finally:
            account._evt_loop.close()


def sign_in():
    prepare_imports()
    email = ""
    while not email:
        email = input("Apple account email: ").strip()
    for _ in range(3):
        password = getpass.getpass("Apple account password (nothing shows as you type or paste): ")
        if password:
            break
        print("No password received. Type or paste it, then press Enter.")
    if not password:
        raise SystemExit("No password entered.")

    def verify(prompt_sent):
        if prompt_sent:
            print("Approve sign-in on your trusted Apple device.")
        else:
            print("Use Get Verification Code on your trusted Apple device.")
        return getpass.getpass("Verification code: ").strip()

    authenticate(email, password, verify)
    print("Signed in. The password-free session was saved locally.")


class SignInCancelled(Exception):
    pass


class BrowserSignIn:
    """Keep one trusted-device challenge on its original worker thread."""

    def __init__(self, on_signed_in):
        self.on_signed_in = on_signed_in
        self.lock = threading.Lock()
        self.result = {}
        self.reply = None
        self.retry_at = 0

    def active(self):
        with self.lock:
            return self.result.get("state") in ("working", "verification")

    def request(self, data):
        action = data.get("action")
        with self.lock:
            if action == "start":
                return self.start(data)
            if not self.result or data.get("id") != self.result["id"]:
                raise ValueError("This sign-in attempt is no longer available. Start again.")
            if action == "status":
                return dict(self.result)
            if action not in ("verify", "cancel") or self.result["state"] != "verification":
                raise ValueError("This sign-in is no longer waiting for a verification code.")
            code = data.get("code") if action == "verify" else None
            if action == "verify" and (not isinstance(code, str) or not re.fullmatch(r"[0-9]{6}", code)):
                raise ValueError("Enter the six-digit verification code.")
            self.result = {"id": self.result["id"], "state": "working"}
            self.reply.put_nowait(code)
            return dict(self.result)

    def start(self, data):
        if self.result.get("state") in ("working", "verification"):
            raise ValueError("An Apple sign-in is already in progress. Finish it or try again in a few minutes.")
        remaining = self.retry_at - time.monotonic()
        if remaining > 0:
            raise ValueError(f"Apple asked you to wait. Try again in about {math.ceil(remaining / 60)} min.")
        email, password = data.get("email"), data.get("password")
        if not isinstance(email, str) or not email.strip() or not isinstance(password, str) or not password:
            raise ValueError("Enter your Apple Account email and password.")
        ident = uuid.uuid4().hex
        self.reply = queue.Queue(maxsize=1)
        self.result = {"id": ident, "state": "working"}
        threading.Thread(target=self.run, args=(ident, email.strip(), password, self.reply), daemon=True).start()
        return dict(self.result)

    def run(self, ident, email, password, reply):
        def publish(state, **details):
            with self.lock:
                self.result = {"id": ident, "state": state, **details}

        def verify(prompt_sent):
            publish("verification", prompt_sent=prompt_sent)
            try:
                code = reply.get(timeout=300)
            except queue.Empty:
                raise TimeoutError() from None
            if code is None:
                raise SignInCancelled()
            return code

        try:
            logging.getLogger("findmy").setLevel(logging.CRITICAL)
            authenticate(email, password, verify)
            self.on_signed_in()
        except SignInCancelled:
            publish("cancelled")
        except (Exception, SystemExit) as exc:
            with self.lock:
                status = getattr(exc, "status_code", None)
                retry = getattr(exc, "retry_after", None)
                if isinstance(retry, (int, float)) and math.isfinite(retry) and retry > 0:
                    self.retry_at = time.monotonic() + retry
                elif status == 429:
                    self.retry_at = time.monotonic() + 300
                self.result = {"id": ident, "state": "failed", "error": sign_in_error(exc)}
        else:
            publish("signed_in")


def sign_in_error(exc):
    if isinstance(exc, AppleSetupRequired) or isinstance(exc, ImportError):
        return "Apple setup is missing on the host. Run the Apple setup in the OpenHaystack guide."
    if isinstance(exc, TimeoutError):
        return "Apple sign-in timed out. Start again when your trusted device is ready."
    if type(exc).__name__ == "InvalidCredentialsError":
        return "Apple rejected the credentials or verification code. Check them and try again."
    if type(exc).__name__ == "AppleServiceUnavailableError":
        status = getattr(exc, "status_code", None)
        if status == 429:
            return "Apple is limiting sign-in attempts. Wait before trying again."
        if status == 503:
            return "Apple sign-in is unavailable (HTTP 503). Try again later."
        if isinstance(status, int):
            return f"Apple declined this sign-in (HTTP {status}). Try again later."
    return "Apple sign-in could not finish. Check your account and trusted device, or see the OpenHaystack guide."


def fetch():
    account = None
    status = retry_after = None
    try:
        prepare_imports()
        if not SESSION.is_file() or not (IDENTITY / "identity.json").is_file():
            raise AppleSessionMissing()
        account = apple_account(json.loads(SESSION.read_text()))
        from findmy import KeyPair

        request = account._asyncacc._http.post

        async def observed_post(*args, **kwargs):
            nonlocal status, retry_after
            response = await request(*args, **kwargs)
            status = response.status_code
            retry_after = response.headers.get("Retry-After")
            return response

        account._asyncacc._http.post = observed_post
        devices = json.load(sys.stdin)
        keys = [KeyPair.from_b64((DATA / d["key_file"]).read_text().strip()) for d in devices]
        batch = account.fetch_location_history(keys)
        return {
            "ok": True,
            "devices": {
                device["id"]: [
                    {
                        "timestamp": report.timestamp.isoformat(),
                        "latitude": report.latitude,
                        "longitude": report.longitude,
                        "accuracy_m": report.horizontal_accuracy,
                        # The tag's Find My status byte, copied into the report by the finder.
                        "status": report_status(report),
                    }
                    for report in batch.get(key, [])
                ]
                for device, key in zip(devices, keys)
            },
        }
    except (Exception, SystemExit) as exc:
        return {"ok": False, "error": type(exc).__name__, "http_status": status, "retry_after": retry_after}
    finally:
        if account is not None:
            account._evt_loop.run_until_complete(account.close())


def report_status(report):
    try:
        return int(report.status)
    except Exception:  # an undecrypted or malformed report keeps its location
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["login", "fetch"])
    args = parser.parse_args()
    os.umask(0o077)
    logging.basicConfig(level=logging.CRITICAL)
    if args.command == "fetch":
        print(json.dumps(fetch()))
        return
    PRIVATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        sign_in()
    except AppleLoginRequired:
        parser.exit(1, "Apple sign-in unavailable. Run the Apple setup and try signing in again.\n")
    except (Exception, SystemExit) as exc:
        parser.exit(
            1, f"Apple sign-in stopped ({type(exc).__name__}). Check the setup and trusted-device sign-in.\n"
        )


if __name__ == "__main__":
    main()
