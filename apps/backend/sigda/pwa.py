from base64 import b64encode
from io import BytesIO

from django.conf import settings
from django.http import FileResponse, JsonResponse
from django.templatetags.static import static
from django.views.decorators.http import require_safe


_PWA_ASSETS = settings.BASE_DIR.parent / "demo"


@require_safe
def manifest(request):
    return JsonResponse(
        {
            "id": "/sigda-gestion-documentaire",
            "name": "SIGDA · Service du Dircab",
            "short_name": "SIGDA",
            "description": "Service du Dircab · préparation, impression et suivi des documents.",
            "lang": "fr",
            "start_url": "/",
            "scope": "/",
            "display": "standalone",
            "display_override": ["standalone", "minimal-ui"],
            "orientation": "any",
            "background_color": "#0a0f1d",
            "theme_color": "#0a0f1d",
            "icons": [
                {
                    "src": static(f"sigda/icons/icon-{size}-rdc.png"),
                    "sizes": f"{size}x{size}",
                    "type": "image/png",
                }
                for size in (192, 512)
            ] + [{"src": static("sigda/icons/maskable-rdc-512.png"), "sizes": "512x512", "type": "image/png", "purpose": "maskable"}],
        },
        content_type="application/manifest+json",
        headers={"Cache-Control":"no-cache"},
    )


@require_safe
def service_worker(request):
    return FileResponse(
        (_PWA_ASSETS / "sw.js").open("rb"),
        content_type="application/javascript",
        headers={"Cache-Control": "no-cache"},
    )


@require_safe
def offline(request):
    emblem = settings.BASE_DIR / "sigda/static/sigda/EmblemRDC.jpg"
    page = (_PWA_ASSETS / "offline.html").read_bytes()
    return FileResponse(
        BytesIO(page.replace(b"__OFFLINE_EMBLEM__", b64encode(emblem.read_bytes()))),
        content_type="text/html; charset=utf-8",
    )
