from gzip import decompress
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.test import TestCase
from django.urls import reverse

from .release import VERSION


class ReleaseTests(TestCase):
    def test_anonymous_uncached_version_has_no_side_effects(self):
        url = reverse('app_version')
        self.assertEqual(url, '/version.json')
        with patch('sigda.release.build_release') as rebuild:
            response = self.client.get(url)
            self.assertEqual(response.json(), {'version': VERSION})
            self.assertRegex(VERSION, r'^[0-9a-f]{12}$')
            self.assertIn('no-store', response['Cache-Control'])
            self.assertEqual(self.client.post(url).status_code, 405)
            self.assertEqual(self.client.head(url).status_code, 200)
            rebuild.assert_not_called()

    def test_single_versioned_login_stylesheet_and_private_resources(self):
        login = self.client.get(reverse('login'))
        self.assertContains(login, 'rel="stylesheet"', count=1)
        self.assertContains(login, f'/assets/login.css?v={VERSION}')
        self.assertContains(login, f'/static/update.js?v={VERSION}" data-version-url="/version.json" defer')
        response = self.client.get(reverse('login_css'), {'v': VERSION}, HTTP_ACCEPT_ENCODING='gzip')
        self.assertEqual(response['Content-Encoding'], 'gzip')
        self.assertIn('immutable', response['Cache-Control'])
        self.assertTrue(response['Content-Type'].startswith('text/css'))
        css = decompress(response.content).decode()
        self.assertIn('/static/source-sans-3.woff2', css)
        self.assertIn('/static/source-serif-4.woff2', css)
        self.assertIn('/static/sigda/EmblemRDC.jpg', css)
        self.assertNotIn('url("./', css)
        self.assertIn('no-store', self.client.get(reverse('login_css'), {'v': 'older'})['Cache-Control'])

    def test_private_workspace_checks_updates_without_renewing_sessions(self):
        user = get_user_model().objects.create_user('release-ops')
        user.groups.add(Group.objects.get_or_create(name='SIGDA_OPS')[0])
        self.client.force_login(user)
        response = self.client.get(reverse('overview'))
        self.assertContains(response, f'/static/update.js?v={VERSION}" data-version-url="/version.json" defer')
        self.assertContains(response, f'/static/dircab.css?v={VERSION}')
        for name in ('app_version', 'login_css'):
            self.assertNotIn('sessionid', self.client.get(reverse(name)).cookies)
