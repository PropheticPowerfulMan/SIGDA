"""Deployment fingerprint and the public, versioned login stylesheet."""
from hashlib import sha256

from django.conf import settings
from django.http import HttpResponse, JsonResponse
from django.views.decorators.cache import never_cache
from django.views.decorators.gzip import gzip_page
from django.views.decorators.http import require_safe


SHARED = settings.BASE_DIR.parent / 'demo'
LOGIN_STYLES = ('app.css', 'login.css', 'service.css', 'typography.css',
                'responsive.css', 'effects.css', 'dircab.css')


def build_release():
    """Read deployment sources once at startup, never per request or from user data."""
    roots = (SHARED, settings.BASE_DIR / 'sigda' / 'static', settings.BASE_DIR / 'templates')
    digest = sha256()
    styles = {}
    for root in roots:
        for path in sorted(root.rglob('*')):
            if not path.is_file():
                continue
            data = path.read_bytes()
            digest.update(path.relative_to(settings.BASE_DIR.parent).as_posix().encode('utf-8') + b'\0')
            digest.update(sha256(data).digest())
            if path.parent == SHARED and path.name in LOGIN_STYLES:
                styles[path.name] = data.decode('utf-8')
    # Preserve stylesheet order and the /static/ base for fonts and the private emblem.
    css = '\n'.join(styles[name] for name in LOGIN_STYLES)
    for quote in ('"', "'", ''):
        css = css.replace('url(' + quote + './', 'url(' + quote + settings.STATIC_URL)
    return digest.hexdigest()[:12], css.encode('utf-8')


VERSION, LOGIN_CSS = build_release()


def release_context(request):
    return {'sigda_version': VERSION}


@never_cache
@require_safe
def app_version(request):
    return JsonResponse({'version': VERSION})


@require_safe
@gzip_page
def login_css(request):
    current = request.GET.get('v') == VERSION
    return HttpResponse(LOGIN_CSS, content_type='text/css; charset=utf-8', headers={
        'Cache-Control': 'public, max-age=31536000, immutable' if current else 'no-store'
    })
