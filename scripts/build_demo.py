"""Assemble the public Pages demo from its static sources and fictitious catalogue."""

import re
import sys
from base64 import b64encode
from contextlib import closing

import pypdfium2 as pdfium
from datetime import date
from hashlib import sha256
from itertools import product
from json import dumps, loads
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory


ROOT = Path(__file__).resolve().parents[1]
DEMO = ROOT / "apps" / "demo"
DIST = ROOT / "dist"
OUTPUT = DIST / "demo"
STATIC_FILES = (
    "index.html", "login.html", "app.css", "login.css", "guide-download.js", "guide-reader.js", "guide-reader.css", "maintenance-dashboard.js", "maintenance-dashboard.css",
    "app.js", "theme.js", "demo-auth.js", "menu.js",
    "manifest.webmanifest", "sw.js", "pwa.js", "offline.html",
    "print.css", "print.js", "preview.js", "document-viewer.js", "document-viewer.css", "document-branding.js",
    "update.js", "requests.js", "routing.css", "dircab.css", "dashboards.js", "shortcuts.js", "usage.js", "statistics.js", "statistics.css",
    "service.js", "service.css", "support.js", "password.js", "effects.js", "effects.css",
    "typography.css", "responsive.css", "source-serif-4.woff2", "source-serif-4-OFL.txt",
    "assistant.js", "drafting.js",
    "fiche.html", "fiche.js", "fiche.css",
    "source-sans-3.woff2", "source-sans-3-OFL.txt",
    "composer.js", "composer.css", "agent-store.js", "qrcode.js", "qrcode-license.txt",
)
ICONS = ("icon-192.png", "icon-512.png", "maskable-512.png", "apple-touch-icon.png", "icon-192-rdc.png", "icon-512-rdc.png", "maskable-rdc-512.png", "apple-touch-icon-rdc.png")
SPECIMEN_DATE = date(2026, 1, 15)
SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")

sys.path.insert(0, str(ROOT / "apps" / "backend"))

from sigda.catalog import AGENTS, DOCUMENT_TYPES, format_date
from sigda.pdf import EMBLEM, render_pdf
from sigda.preview import render_preview
from sigda.role_schema import ROLES
from sigda.guidance import ALIASES, GUIDES, STOPWORDS
from sigda.wording import STYLES, document_text
from sigda.document_fonts import BODY_FONT_PATH
from sigda.pdf import FOOTER
from sigda.social_icons import ICONS as SOCIAL_ICONS
from sigda.composition_schema import COMMON_FIELDS, IDENTITY_FIELDS, MODELS, OPENINGS, CLOSINGS


def validate_output(files: set[Path]) -> None:
    """Reject extra files and filesystem redirects before publishing the build."""
    directories = {Path("."), Path("assets"), Path("assets/specimens"), Path("assets/icons")}
    for directory in (DIST, *(OUTPUT / relative for relative in sorted(directories))):
        if directory.is_symlink() or directory.resolve() != directory:
            raise ValueError(f"Chemin de sortie redirigé : {directory}")
        if directory.exists() and not directory.is_dir():
            raise ValueError(f"Le chemin de sortie n’est pas un dossier : {directory}")
        if directory == DIST or not directory.exists():
            continue
        for item in directory.iterdir():
            relative = item.relative_to(OUTPUT)
            if item.is_symlink() or relative not in files | directories:
                raise ValueError(f"Élément inattendu dans la sortie : {item}")
            if relative in files and not item.is_file():
                raise ValueError(f"Le fichier de sortie attendu n’est pas un fichier : {item}")


def bundle_login(html: str, deployment: dict, staging: Path) -> str:
    """Render a styled login on the first response, without waiting for the catalogue."""
    styles = re.compile(r'<link rel="stylesheet" href="\./([a-z-]+\.css)">')
    scripts = re.compile(r'<script src="\./([a-z-]+\.js)" defer></script>')

    def source(name):
        if name not in STATIC_FILES:
            raise ValueError(f"Ressource de connexion non déclarée : {name}")
        return (DEMO / name).read_text(encoding="utf-8")

    css = "\n".join(source(name) for name in styles.findall(html))
    # All source stylesheets share the page's directory, so relative URLs stay valid.
    if not css or "</style" in css.lower():
        raise ValueError("Feuilles de style de connexion invalides")
    javascript = []
    for name in scripts.findall(html):
        if name == "catalogue.js":
            javascript.append(f"const deploymentConfig = {dumps(deployment)};")
        else:
            javascript.append(source(name))
    (staging / "signin.js").write_text("\n;\n".join(javascript), encoding="utf-8")
    html = scripts.sub("", styles.sub("", html))
    # Apply the user's palette before the first paint, even if scripts are still downloading.
    bootstrap = """<script>try{if(localStorage.getItem("sigda-theme")==="dark")document.documentElement.dataset.theme="dark"}catch{}</script>"""
    head = f'{bootstrap}\n<style>{css}</style>\n<script src="./signin.js" defer></script>'
    return html.replace("</head>", head + "\n</head>")


def render_manual(source, destination, digest):
    """One page per request, plus a searchable text index, for phones without a PDF plug-in."""
    pages = []
    with closing(pdfium.PdfDocument(source)) as manual:
        headings = {item.get_dest().get_index(): item.get_title() for item in manual.get_toc()}
        title = "Manuel d’utilisation"
        for index in range(len(manual)):
            title = headings.get(index, title)
            with closing(manual[index]) as page, closing(page.get_textpage()) as text:
                pages.append({"title": title, "text": text.get_text_bounded().replace("\r", "")})
                with closing(page.render(scale=2.75)) as bitmap, bitmap.to_pil() as image:
                    image.convert("RGB").save(destination / f"guide-{index+1:03}.jpg", quality=89)
    (destination / "guide.json").write_text(
        dumps({"sha256": digest, "pages": pages}, ensure_ascii=False), encoding="utf-8"
    )


def build_demo() -> None:
    if any(not SLUG.fullmatch(key) for key in (*DOCUMENT_TYPES, *AGENTS)):
        raise ValueError("Les identifiants du catalogue doivent être des slugs ASCII.")

    specimens = {
        Path("assets/specimens") / f"{kind}-{agent}{'' if style == 'classique' else '-' + style}.pdf": (kind, agent, style)
        for kind, agent, style in product(DOCUMENT_TYPES, AGENTS, STYLES)
    }
    if len(specimens) != len(DOCUMENT_TYPES) * len(AGENTS) * len(STYLES):
        raise ValueError("Deux spécimens partagent le même nom de fichier.")

    sources = {Path(name): DEMO / name for name in STATIC_FILES}
    sources[Path('guide-utilisateur-sigda-demo.pdf')]=ROOT/'docs/manual/Guide_utilisateur_SIGDA_demo.pdf'
    guide_hash=sha256(sources[Path('guide-utilisateur-sigda-demo.pdf')].read_bytes()).hexdigest()
    sources[Path("assets/EmblemRDC.jpg")] = EMBLEM
    for name in ICONS:
        sources[Path("assets/icons") / name] = EMBLEM.parent / "icons" / name
    for source in sources.values():
        if source.resolve() != source or not source.is_file():
            raise ValueError(f"Ressource absente ou redirigée : {source}")

    public_agents = {
        key: {"name": agent.name, "registration": agent.registration, "service": agent.service, "job": agent.job, "grade": agent.grade}
        for key, agent in AGENTS.items()
    }
    public_documents = {
        key: {"title": kind.title, "description": kind.description, "category": kind.category}
        for key, kind in DOCUMENT_TYPES.items()
    }
    deployment = loads((ROOT / "config/deployment.json").read_text(encoding="utf-8"))
    catalogue = f"const deploymentConfig = {dumps(deployment)};\n"
    catalogue += f"const institutionalFooter = {dumps(FOOTER)};\nconst institutionalIcons = {dumps(SOCIAL_ICONS)};\n"
    catalogue += f"const workflowRoles = {dumps(ROLES)};\n"
    catalogue += f"const agents = {dumps(public_agents)};\nconst documents = {dumps(public_documents)};\n"
    catalogue += f"const assistantGuides = {dumps(GUIDES)};\n"
    catalogue += f"const assistantAliases = {dumps(ALIASES)};\n"
    catalogue += f"const assistantStopwords = {dumps(sorted(STOPWORDS))};\n"
    catalogue += f"const wordingStyles = {dumps(STYLES)};\n"
    wordings = {key: {agent_key: {style: document_text(key, agent, format_date(SPECIMEN_DATE), style)
                for style in STYLES} for agent_key, agent in AGENTS.items()} for key in DOCUMENT_TYPES}
    catalogue += f"const documentWordings = {dumps(wordings)};\n"
    catalogue += f"const compositionSchema = {dumps({'models': MODELS, 'identity': IDENTITY_FIELDS, 'common': COMMON_FIELDS, 'openings': OPENINGS, 'closings': CLOSINGS})};\n"
    fragment = ROOT / 'apps/backend/templates/composer_form.html'
    digest_fragment = fragment.read_text(encoding='utf-8')
    maintenance_fragment = (DEMO / 'maintenance-panel.html').read_text(encoding='utf-8')
    digest = sha256(catalogue.encode("utf-8"))
    reader = (DEMO / "guide-reader.html").read_text(encoding="utf-8")
    digest.update(reader.encode("utf-8"))
    digest.update(digest_fragment.encode('utf-8'))
    digest.update(maintenance_fragment.encode('utf-8'))
    digest.update((ROOT / 'apps/backend/templates/statistics_panel.html').read_bytes())
    for relative, source in sorted(sources.items()):
        digest.update(relative.as_posix().encode("utf-8"))
        if source.suffix in {".html", ".css", ".js", ".webmanifest", ".txt"}:
            digest.update(source.read_text(encoding="utf-8").encode("utf-8"))
        else:
            digest.update(source.read_bytes())
    for source in (Path(__file__), ROOT / 'apps/backend/sigda/pdf.py', ROOT / 'apps/backend/sigda/wording.py', ROOT / 'apps/backend/sigda/document_qr.py', ROOT / 'apps/backend/sigda/document_fonts.py', ROOT / 'apps/backend/sigda/document_identity.py', ROOT / 'apps/backend/sigda/social_icons.py'):
        digest.update(source.read_text(encoding="utf-8").encode("utf-8"))
    digest.update(BODY_FONT_PATH.read_bytes())
    revision = digest.hexdigest()[:12]

    previews = {path.with_suffix(".png") for path in specimens}
    files = {*sources, *previews, Path("catalogue.js"), Path("signin.js"), Path("version.json"), Path(".nojekyll")}
    guide = sources[Path("guide-utilisateur-sigda-demo.pdf")]
    with closing(pdfium.PdfDocument(guide)) as manual:
        reader_files = {Path(f"assets/guide-{n + 1:03}.jpg") for n in range(len(manual))}
    files.update(reader_files | {Path("assets/guide.json")})
    previous_pages = {p.relative_to(OUTPUT) for p in (OUTPUT / "assets").glob("guide-[0-9][0-9][0-9].jpg")}
    retired_fonts = {Path(name) for name in (
        "eb-garamond.ttf", "eb-garamond-latin.woff2", "eb-garamond-license.txt",
        "manrope.ttf", "manrope-license.txt", "dm-sans.ttf", "font-license.txt",
    )}
    obsolete = set(specimens) | (previous_pages - reader_files) | retired_fonts
    validate_output(files | obsolete)
    DIST.mkdir(exist_ok=True)

    with TemporaryDirectory(prefix="sigda-demo-", dir=DIST) as temp:
        staging = Path(temp) / "site"
        (staging / "assets" / "specimens").mkdir(parents=True)
        render_manual(guide, staging / "assets", guide_hash)
        (staging / "version.json").write_text(dumps({"version": revision}), encoding="utf-8")
        (staging / "catalogue.js").write_text(catalogue, encoding="utf-8")
        for relative, source in sources.items():
            target = staging / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            if relative.suffix == ".html":
                html = source.read_text(encoding="utf-8")
                html = html.replace("<!-- GUIDE_READER -->", reader)
                html = html.replace("__RELEASE__",revision).replace('__GUIDE_SHA256__',guide_hash).replace('./guide-utilisateur-sigda-demo.pdf','./guide-utilisateur-sigda-demo.pdf?v='+guide_hash[:12])
                html = html.replace('<!-- COMPOSER_FORM -->', digest_fragment).replace('<!-- MAINTENANCE_PANEL -->',maintenance_fragment)
                html = html.replace('<!-- STATISTICS_PANEL -->', (ROOT / 'apps/backend/templates/statistics_panel.html').read_text(encoding='utf-8'))
                if relative.name == "offline.html":
                    html = html.replace("__OFFLINE_EMBLEM__", b64encode(EMBLEM.read_bytes()).decode("ascii"))
                if relative.name == "login.html":
                    html = bundle_login(html, deployment, staging)
                if relative.name != "offline.html":
                    html = html.replace("</head>", '<script src="./update.js" data-version-url="./version.json" defer></script>\n</head>')
                html = re.sub(r'((?:src|href)="\./[a-z-]+\.(?:css|js|webmanifest))"', rf'\1?v={revision}"', html)
                target.write_text(html, encoding="utf-8")
            else:
                copyfile(source, target)

        date_label = format_date(SPECIMEN_DATE)
        for relative, (kind, agent_key, style) in specimens.items():
            document = DOCUMENT_TYPES[kind]
            agent = AGENTS[agent_key]
            reference = f"SPEC-{document.prefix}-{agent.registration}-{SPECIMEN_DATE.year}"
            pdf = render_pdf(kind, document, agent, reference, date_label, wording=style, preview_only=True)
            (staging / relative.with_suffix(".png")).write_bytes(render_preview(pdf))
        (staging / ".nojekyll").touch()

        validate_output(files | obsolete)
        if not OUTPUT.exists():
            staging.rename(OUTPUT)
        else:
            for relative in sorted(files):
                destination = OUTPUT / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                (staging / relative).replace(destination)
            for relative in obsolete:
                old_file = OUTPUT / relative
                if old_file.is_file() and old_file.resolve().is_relative_to(OUTPUT.resolve()):
                    old_file.unlink()


if __name__ == "__main__":
    try:
        build_demo()
    except (OSError, ValueError) as error:
        raise SystemExit(f"Impossible de construire la démonstration. {error}") from error
    print(f"Démonstration prête dans {OUTPUT.relative_to(ROOT)}.")
