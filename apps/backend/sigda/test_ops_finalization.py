from datetime import date
from hashlib import sha256
from unittest.mock import patch
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.core import signing
from django.test import TestCase
from django.urls import reverse

from .models import DocumentRequest, UsageEvent
from . import test_workflow as workflow_fixture


class OpsFinalizationTests(TestCase):
    setUp = workflow_fixture.WorkflowTests.setUp
    act = workflow_fixture.WorkflowTests.act

    def test_ops_issues_printable_archive_without_any_hierarchical_approval(self):
        self.assertEqual(self.act('OPS','finalize').status_code,302)
        self.record.refresh_from_db()
        self.assertEqual(self.record.status,'approved')
        self.assertFalse(self.record.tasks.filter(state='pending').exists())
        self.assertFalse(self.record.tasks.filter(stage__in=['COORD','AP','DIRCAB']).exists())
        archived=bytes(self.record.issued_pdf)
        self.assertTrue(archived.startswith(b'%PDF-'))
        self.assertEqual(self.record.issued_hash,sha256(archived).hexdigest())
        self.assertEqual(self.record.events.filter(event_type='finalize',actor_role='OPS').count(),1)
        self.assertTrue(UsageEvent.objects.filter(actor=self.accounts['OPS'],action='finalize').exists())
        self.assertEqual(self.client.get(reverse('saved_document',args=[self.record.pk,'pdf'])).content,archived)
        self.assertEqual(self.record.accesses.count(),1)
        self.assertEqual(self.act('OPS','finalize').status_code,409)
        self.record.refresh_from_db()
        self.assertEqual(bytes(self.record.issued_pdf),archived)
        self.assertEqual(self.record.events.filter(event_type='finalize').count(),1)

    def test_only_the_owner_ops_may_finalize_and_other_roles_keep_existing_tasks(self):
        self.record.status='submitted'
        self.record.save(update_fields=['status'])
        self.record.tasks.update(stage='COORD',assignee=self.accounts['COORD'])
        self.assertEqual(self.act('COORD','finalize').status_code,403)
        self.assertEqual(self.act('DIRCAB','finalize').status_code,403)
        outsider=get_user_model().objects.create_user('other-ops')
        outsider.groups.add(Group.objects.get(name='SIGDA_OPS'))
        self.client.force_login(outsider)
        self.assertEqual(self.client.post(reverse('request_transition',args=[self.record.pk]),{'action':'finalize','revision':1,'cycle':1}).status_code,404)
        self.assertEqual(self.act('OPS','finalize').status_code,302)
        self.record.refresh_from_db()
        self.assertFalse(self.record.tasks.filter(state='pending').exists())
        self.assertEqual(self.record.tasks.get(stage='COORD').state,'completed')

    def test_stale_or_tampered_versions_cannot_be_finalized(self):
        self.assertEqual(self.act('OPS','finalize',revision=999).status_code,409)
        self.record.payload['text']+=' Contenu modifié sans nouvelle révision.'
        self.record.save(update_fields=['payload'])
        self.assertEqual(self.act('OPS','finalize').status_code,409)
        self.record.refresh_from_db()
        self.assertFalse(self.record.issued_pdf)

    def test_expiration_blocks_issuance_but_preserves_existing_final_pdf(self):
        with patch('sigda.service_policy.timezone.localdate',return_value=date(2028,1,1)):
            self.assertEqual(self.act('OPS','finalize').status_code,403)
        self.assertEqual(self.act('OPS','finalize').status_code,302)
        with patch('sigda.service_policy.timezone.localdate',return_value=date(2028,1,1)):
            self.assertEqual(self.client.get(reverse('saved_document',args=[self.record.pk,'pdf'])).status_code,200)

    def test_composer_can_save_and_finalize_in_one_action(self):
        self.client.force_login(self.accounts['OPS'])
        identity=uuid4()
        snapshot={**self.record.payload,'id':str(identity),'owner':self.accounts['OPS'].pk,'base_revision':0}
        ticket=signing.dumps(snapshot,salt='sigda-composition',compress=True)
        response=self.client.post(reverse('compose_save'),{'ticket':ticket,'finalize':'1'})
        self.assertEqual(response.status_code,200)
        record=DocumentRequest.objects.get(pk=identity)
        self.assertEqual(record.status,'approved')
        self.assertTrue(record.issued_pdf)
        page=self.client.get(response.json()['url'])
        self.assertContains(page,'Ouvrir et imprimer le PDF final')
        self.assertNotContains(page,'Soumettre à COORD')
        self.assertEqual(self.client.get(reverse('saved_document',args=[identity,'pdf'])).status_code,200)
