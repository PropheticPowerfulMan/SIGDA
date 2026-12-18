from hashlib import sha256
from datetime import date
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.test import TestCase
from django.urls import reverse

from .composition import render_composed
from .composition_schema import compose_text
from .models import DocumentRequest, RequestEvent, ValidationTask, UsageEvent
from .workflow import payload_digest, new_task


class WorkflowTests(TestCase):
    def setUp(self):
        self.accounts = {}
        for role in ('OPS', 'COORD', 'AP', 'DIRCAB'):
            user = get_user_model().objects.create_user(role.lower())
            user.groups.add(Group.objects.get_or_create(name='SIGDA_' + role)[0])
            self.accounts[role] = user
        self.other = get_user_model().objects.create_user('other')
        self.other.groups.add(Group.objects.get(name='SIGDA_COORD'))
        data = {'kind': 'attestation-service', 'wording': 'classique', 'name': 'Agent Fictif', 'registration': 'DEMO-101',
                'service': 'Archives', 'job': 'Archiviste', 'grade': 'Agent', 'issuer_service': 'Direction administrative',
                'place': 'Kinshasa', 'issue_date': '2026-11-11', 'signatory': 'Responsable Démo', 'signatory_role': 'Directeur',
                'since': '2024-01-01', 'purpose': 'compléter le dossier'}
        payload = {'data': data, 'text': compose_text(data), 'reference': 'SPEC-ATS-DEMO-101-2026'}
        self.record = DocumentRequest.objects.create(owner=self.accounts['OPS'], agent_key='saisie', document_key=data['kind'], payload=payload, payload_hash=payload_digest(payload))
        new_task(self.record, 'OPS', self.accounts['OPS'], self.accounts['OPS'])

    def act(self, role, action, target=None, **extra):
        self.record.refresh_from_db()
        self.client.force_login(self.accounts[role])
        return self.client.post(reverse('request_transition', args=[self.record.pk]), {
            'action': action, 'revision': self.record.revision, 'cycle': self.record.cycle,
            **({'assignee': self.accounts[target].pk} if target else {}), **extra})

    def complete(self):
        self.assertEqual(self.act('OPS', 'finalize').status_code, 302)
        self.record.refresh_from_db()

    def test_old_hierarchy_actions_cannot_issue_or_change_a_document(self):
        self.assertEqual(self.act('OPS', 'submit', 'COORD').status_code, 403)
        for role in ('COORD', 'AP', 'DIRCAB'):
            for action in ('approve', 'return', 'reject'):
                self.assertEqual(self.act(role, action, note='Essai').status_code, 403)
            self.assertEqual(self.client.get(reverse('request_detail', args=[self.record.pk])).status_code, 200)
        self.record.refresh_from_db()
        self.assertEqual(self.record.status, 'draft')
        self.assertFalse(self.record.issued_pdf)
        self.assertFalse(self.record.tasks.exclude(stage='OPS').exists())
        self.complete()
        self.assertEqual(self.record.issued_hash, sha256(bytes(self.record.issued_pdf)).hexdigest())
        self.assertIn(b'TimesNewRomanPSMT', bytes(self.record.issued_pdf))

    def test_only_saving_changed_content_can_resolve_a_correction(self):
        self.client.force_login(self.accounts['AP'])
        self.assertEqual(self.client.post(reverse('request_correction', args=[self.record.pk]), {
            'revision': 1, 'correction_version': 0, 'document_status': 'draft', 'reason': 'Rectifier le lieu'
        }).status_code, 302)
        self.complete()
        self.assertEqual(self.record.status, 'approved')
        self.assertIsNone(self.record.corrections.get().resolved_revision_id)
        self.assertEqual(self.client.get(reverse('saved_document', args=[self.record.pk, 'pdf'])).content,
                         bytes(self.record.issued_pdf))

    def test_return_and_rejection_are_disabled_even_on_old_assigned_tasks(self):
        self.record.tasks.update(stage='DIRCAB', assignee=self.accounts['DIRCAB'])
        self.record.status = 'dircab'
        self.record.save(update_fields=['status'])
        for action in ('approve', 'return', 'reject'):
            self.assertEqual(self.act('DIRCAB', action, note='Motif').status_code, 403)
        self.assertFalse(self.record.issued_pdf)
        self.complete()
        self.assertTrue(self.record.issued_pdf)

    def test_statistics_are_reserved_to_dircab_and_exclude_document_bodies(self):
        self.complete()
        for role in ('OPS', 'COORD', 'AP'):
            self.client.force_login(self.accounts[role])
            self.assertEqual(self.client.get(reverse('activity')).status_code, 403)
            self.assertNotContains(self.client.get(reverse('overview')), 'title="Activité"')
        self.client.force_login(self.accounts['DIRCAB'])
        response = self.client.get(reverse('activity'))
        self.assertEqual(response.status_code, 200)
        data = response.context['statistics_data']
        self.assertEqual(len(data['records']), 1)
        self.assertEqual(len(data['records'][0]['tasks']), 1)
        self.assertNotIn('Agent Fictif', str(data))
        self.assertTrue(any(e['action'] == 'finalize' for e in data['usage']))
        self.assertIn('no-store', response['Cache-Control'])

    def test_roles_cannot_prepare_or_modify_agent_data_and_ambiguous_roles_fail_closed(self):
        for role in ('COORD', 'AP', 'DIRCAB'):
            self.client.force_login(self.accounts[role])
            self.assertEqual(self.client.get(reverse('compose')).status_code, 403)
            self.assertEqual(self.client.post(reverse('agent_save'), {}).status_code, 403)
        self.accounts['OPS'].groups.add(Group.objects.get(name='SIGDA_DIRCAB'))
        self.assertEqual(self.act('OPS', 'submit', 'COORD').status_code, 403)
        self.assertEqual(self.client.get(reverse('activity')).status_code, 403)

    def test_final_archive_hash_is_verified_on_every_open(self):
        self.complete()
        self.record.issued_pdf = b'altered'
        self.record.save(update_fields=['issued_pdf'])
        self.assertEqual(self.client.get(reverse('saved_document', args=[self.record.pk, 'pdf'])).status_code, 409)

    def test_expiration_preserves_final_pdf_and_blocks_new_submissions(self):
        with patch('sigda.service_policy.timezone.localdate', return_value=date(2028, 1, 1)):
            self.assertEqual(self.act('OPS', 'finalize').status_code, 403)
        self.complete()
        with patch('sigda.service_policy.timezone.localdate', return_value=date(2028, 1, 1)):
            response = self.client.get(reverse('saved_document', args=[self.record.pk, 'pdf']))
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.content, bytes(self.record.issued_pdf))
