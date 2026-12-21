#!/usr/bin/env python3
"""
make_qr.py — genera el TOKEN y el QR de configuración del inventario.

Uso:
    python3 tools/make_qr.py --site https://USUARIO.github.io/REPO/ \
                             --script-url https://script.google.com/macros/s/XXXX/exec

    # Regenerar el QR con un token que ya existe (sin rotarlo):
    python3 tools/make_qr.py --site ... --script-url ... --token "$TOKEN_ACTUAL"

Qué hace:
  1. Genera un token aleatorio (secrets.token_urlsafe(32) → 43 caracteres) salvo que
     pases --token.
  2. Lo imprime para que lo pegues en Script Properties como TOKEN.
  3. Guarda un PNG con el QR del enlace  https://SITIO/#u=<URL_SCRIPT>&t=<TOKEN>.

El PNG y el token son SECRETOS: no los subas al repositorio (.gitignore ya ignora
qr-config*.png). Guárdalos fuera del repo o bórralos después de usarlos.

Requisito: pip install segno   (librería pura de Python, sin dependencias)
"""
import argparse
import re
import secrets
import sys
from urllib.parse import quote, urlparse

SCRIPT_URL_RE = re.compile(r"^https://script\.google\.com/(?:a/macros/[^/?#]+|macros)/s/[A-Za-z0-9_-]+/exec$")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{32,}$")


def build_link(site: str, script_url: str, token: str) -> str:
    base = site.split("#", 1)[0]
    if not base.endswith("/") and not base.endswith(".html"):
        base += "/"
    return f"{base}#u={quote(script_url, safe='')}&t={token}"


def main() -> int:
    p = argparse.ArgumentParser(description="Genera el token y el QR de configuración del inventario.")
    p.add_argument("--site", required=True, help="URL pública de la web (https://...)")
    p.add_argument("--script-url", required=True, help="URL /exec de la aplicación web de Apps Script")
    p.add_argument("--token", help="Usar este token en vez de generar uno nuevo (mín. 32 caracteres [A-Za-z0-9_-])")
    p.add_argument("--out", default="qr-config.png", help="Ruta del PNG (por defecto qr-config.png, ignorado por git)")
    p.add_argument("--print-link", action="store_true", help="Imprimir también el enlace completo (contiene el token)")
    args = p.parse_args()

    site = urlparse(args.site)
    if site.scheme != "https" or not site.netloc:
        p.error("--site debe ser una URL https:// (la cámara solo funciona con HTTPS)")
    if not SCRIPT_URL_RE.match(args.script_url):
        p.error("--script-url debe ser la URL de la aplicación web: https://script.google.com/macros/s/.../exec")

    token = args.token or secrets.token_urlsafe(32)
    if not TOKEN_RE.match(token):
        p.error("--token debe tener al menos 32 caracteres de [A-Za-z0-9_-]")

    link = build_link(args.site, args.script_url, token)

    try:
        import segno
    except ImportError:
        print("Falta la librería 'segno'. Instálala con:  pip install segno", file=sys.stderr)
        return 1

    qr = segno.make(link, error="m")
    qr.save(args.out, scale=8, border=4)

    if not args.token:
        print("TOKEN nuevo (pégalo en Apps Script → Configuración del proyecto → Propiedades del script → TOKEN):")
        print()
        print("    " + token)
        print()
    print(f"QR de configuración guardado en: {args.out}")
    if args.print_link:
        print("Enlace de configuración (equivale al QR; trátalo como una contraseña):")
        print("    " + link)
    print("No subas el PNG ni el token al repositorio.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
