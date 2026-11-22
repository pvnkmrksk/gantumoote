# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 Pavan Kumar Kaushik. Part of gantumoote, https://github.com/pvnkmrksk/gantumoote (see NOTICE).
"""Render the repository's self-hosting guide inside the private dashboard."""

from markdown import markdown

from .settings import PROJECT

GUIDES = {
    "raspberry-pi": "1-start-the-dashboard",
    "openhaystack": "apple-find-my",
    "hubble": "hubble",
    "devices": "history-keys-and-backups",
}


def guide_html(name):
    source = (PROJECT / "README.md").read_text()
    body = markdown(source, extensions=["fenced_code", "tables", "toc"])
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Gantumoote · Setup guide</title>
<style>
:root {{
    color-scheme: light dark;
    --paper: #fdfcf9; --ink: #271f20; --line: #ded7cf; --soft: #f1ede8; --link: #803803;
    background: var(--paper); color: var(--ink);
}}
@media (prefers-color-scheme: dark) {{
    :root {{ --paper: #221c28; --ink: #f5eef5; --line: #45394a; --soft: #302638; --link: #ffba80; }}
}}
* {{ box-sizing: border-box }}
body {{ margin: 0; font: 16px/1.65 system-ui, sans-serif }}
nav {{ position: sticky; top: 0; background: var(--paper); border-bottom: 1px solid var(--line); }}
nav div, article {{ max-width: 860px; padding-inline: clamp(18px, 5vw, 40px); margin: auto; }}
nav div {{ display: flex; align-items: center; flex-wrap: wrap; gap: 6px 20px; }}
nav a {{ display: inline-flex; align-items: center; min-height: 46px; font-size: 14px; font-weight: 650; }}
article {{ padding-block: 21px 48px; overflow-wrap: anywhere }}
h1, h2, h3 {{ line-height: 1.24; scroll-margin-top: 110px }}
h1 {{ font-size: clamp(29px, 6vw, 42px); letter-spacing: -.035em; }}
h2 {{ padding-top: 18px; border-top: 1px solid var(--line); margin-top: 32px; }}
a {{ color: var(--link); text-underline-offset: .17em }}
a:focus-visible {{ outline: 2px solid currentColor; outline-offset: 3px }}
code {{ background: var(--soft); border-radius: 4px; padding: 2px 4px }}
pre, table {{ overflow: auto; max-width: 100%; }}
pre {{ padding: 15px; background: var(--soft); border-radius: 10px; }}
pre code {{ padding: 0; }}
table {{ display: block; border-collapse: collapse; }}
th, td {{ padding: .5rem; border-bottom: 1px solid var(--line); text-align: left; }}
</style>
</head>
<body>
<nav aria-label="Setup guide"><div><a href="/">← Dashboard</a><a href="#{GUIDES[name]}">Jump to this section ↓</a></div></nav>
<article>{body}</article>
</body>
</html>"""
