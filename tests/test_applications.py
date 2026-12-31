import io
import json
import re
import unittest
import zipfile
from unittest.mock import MagicMock, patch

from google.api_core.exceptions import NotFound, PreconditionFailed
from pypdf import PdfReader

from tests import paths  # noqa: F401
import compat
import config
import cv_pdf
import cv_tailor as t
import cv_text
import inbox

CV = """ALEX EXAMPLE
Platform Engineer
Berlin · alex@example.com · +49 170 0000000
SUMMARY
I run Kubernetes platforms.
SKILLS
Infrastructure: Terraform, ArgoCD
EXPERIENCE
Platform Engineer | Acme GmbH | 2024 - Present
● Operate 50+ EKS clusters in AWS with a focus on
security.
● Write Terraform modules.
DevOps Engineer | Beta Ltd | 2020 - 2023
● Security: Deployed Falco for runtime alerts.
PROJECTS
● tokenwatch: Go operator that watches tokens.
CERTIFICATIONS
CKS | CNCF | 2026
LANGUAGES
English: Native
"""
RAW = {'name': 'ALEX EXAMPLE', 'headline': 'Platform Engineer', 'location': 'Berlin',
       'sections': [{'heading': 'EXPERIENCE', 'kind': 'experience'}, {'heading': 'SUMMARY', 'kind': 'summary'}, {'heading': 'SKILLS', 'kind': 'skills'},
                    {'heading': 'PROJECTS', 'kind': 'projects'}, {'heading': 'CERTIFICATIONS', 'kind': 'certifications'}, {'heading': 'LANGUAGES', 'kind': 'languages'}],
       'summary': ['I run Kubernetes platforms.'], 'skills': [{'group': 'Infrastructure:', 'items': ['Terraform', 'ArgoCD']}],
       'experience': [{'title': 'Platform Engineer', 'company': 'Acme GmbH', 'location': '', 'dates': '2024 - Present',
                       'bullets': ['Operate 50+ EKS clusters in AWS with a focus on security.', 'Write Terraform modules.']},
                      {'title': 'DevOps Engineer', 'company': 'Beta Ltd', 'location': '', 'dates': '2020 - 2023',
                       'bullets': ['Security: Deployed Falco for runtime alerts.']}],
       'projects': ['tokenwatch: Go operator that watches tokens.'], 'certifications': ['CKS | CNCF | 2026'], 'education': [],
       'languages': ['English: Native'], 'other': []}
AD = ('We run Kubernetes on AWS and use Datadog. You know Terraform and you like clear writing. '
      'You will work with product teams every day and help them ship. ' * 3)
JOB = {'title': 'Senior Platform Engineer', 'company': 'Pay Co', 'ad': AD, 'url': ''}
WROTE = {'requirements': [{'id': 'a', 'text': 'Terraform', 'quote': 'You know Terraform', 'must': True, 'evidence': ['r1b2', 'zz9']},
                          {'id': 'b', 'text': 'Rust', 'quote': 'You must know Rust', 'must': True, 'evidence': []}],
         'summary': [{'text': 'I operate 50+ EKS clusters in AWS.', 'sources': ['r1b1'], 'covers': ['a']}],
         'experience': [{'role': 'Role r1', 'bullets': [{'text': 'Run 50+ EKS clusters in AWS, focused on security.', 'sources': ['[r1b1]'], 'covers': []},
                                                        {'text': 'Write Terraform modules for Datadog.', 'sources': ['r1b2'], 'covers': ['a']}]}],
         'projects': [{'text': 'tokenwatch: a Go operator that watches tokens.', 'sources': ['p1'], 'covers': []}],
         'skills': [{'group': 'x', 'items': ['s2', 's1', 's9']}]}
MATCH = {'requirements': [{'text': 'Terraform', 'quote': 'You know Terraform', 'must': True, 'match': 'met', 'evidence': ['[r1b2]'], 'note': 'You write modules.'},
                          {'text': 'Datadog', 'quote': 'use Datadog', 'must': True, 'match': 'met', 'evidence': ['zz9'], 'note': 'You use it daily.'},
                          {'text': 'Rust', 'quote': 'You must know Rust', 'must': True, 'match': 'missing', 'evidence': [], 'note': 'No Rust.'},
                          {'text': 'Writing', 'quote': 'clear writing', 'must': False, 'match': 'missing', 'evidence': ['r1b1'], 'note': 'Not shown.'}]}
LETTER = {'contact': 'Nobody Named', 'paragraphs': [[{'text': 'At Acme I operate 50+ EKS clusters.', 'sources': ['r1b1']}],
                                                   [{'text': 'I have 9 years of experience.', 'sources': ['r1b1']}, {'text': 'I would be glad to talk.', 'sources': []}]]}


REAL_MODEL = t.Model


class Fake:
    """Answers by schema; the checker approves everything unless told otherwise."""
    def __init__(self, fixes=None, refuse=()):
        self.fixes, self.refuse, self.spent, self.name, self.seen, self.features = fixes or {}, refuse, 0.01, 'x/y', [], []

    def ask(self, feature, system, user, schema, max_tokens=0):
        self.seen.append(user)
        self.features.append(feature)
        if schema is t.IMPORT_SCHEMA: return json.loads(json.dumps(RAW))
        if schema is t.CV_SCHEMA: return json.loads(json.dumps(WROTE))
        if schema is compat.SCORE_SCHEMA: return {'covered': ['Terraform'], 'lacking': ['Rust'], 'score': 74, 'verdict': 'Good on Terraform.'}
        if schema is compat.SCHEMA: return json.loads(json.dumps(MATCH))
        if schema is t.LETTER_SCHEMA: return json.loads(json.dumps(LETTER))
        if schema is t.FIX_SCHEMA:
            rows = re.findall(r'^id: (\w+)\nline: (.+)', user, re.M)
            return {'lines': [{'id': i, 'text': next((v for k, v in self.fixes.items() if k in line), line)} for i, line in rows]}
        rows = re.findall(r'^id: (\w+)\nline: (.+)', user, re.M)
        return {'verdicts': [{'id': i, 'verdict': 'overstated' if any(r in line for r in self.refuse) else 'supported', 'problem': 'too strong'} for i, line in rows]}


def profile():
    return t.read_cv(Fake(), CV, ['https://github.com/alex'])


class TextTests(unittest.TestCase):
    def test_docx_text_and_links(self):
        w = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
        out = io.BytesIO()
        with zipfile.ZipFile(out, 'w') as z:
            z.writestr('word/document.xml', f'<w:document {w}><w:body>' + ''.join(f'<w:p><w:r><w:t>{l}</w:t></w:r></w:p>' for l in CV.split('\n')) + '</w:body></w:document>')
            z.writestr('word/_rels/document.xml.rels', '<R><Relationship Target="https://github.com/alex"/></R>')
        text, links = cv_text.extract('cv.docx', out.getvalue())
        self.assertIn('Write Terraform modules.', text)
        self.assertEqual(links, ['https://github.com/alex'])

    def test_refuses_what_it_cannot_read(self):
        for name, data in [('cv.exe', b'MZ' * 100), ('cv.pdf', b'%PDF-1.4 broken'), ('cv.txt', b'short'), ('cv.docx', b'PK\x03\x04 broken'),
                           ('cv.txt', b'a' * (cv_text.MAX_BYTES + 1))]:
            with self.assertRaises(cv_text.Unreadable, msg=name): cv_text.extract(name, data)


class ImportTests(unittest.TestCase):
    def test_facts_are_exact_and_contact_details_stay_home(self):
        model = Fake()
        p = t.read_cv(model, CV)
        self.assertEqual(p['missed'], [])
        self.assertEqual(t.facts(p)['r1b1'], 'Operate 50+ EKS clusters in AWS with a focus on security.')
        self.assertEqual(p['contact']['email'], 'alex@example.com')
        self.assertEqual(p['contact']['phone'], '+49 170 0000000')
        self.assertEqual([s['heading'] for s in p['sections']][:3], ['SUMMARY', 'SKILLS', 'EXPERIENCE'])  # the CV's order, not the model's
        self.assertNotIn('alex@example.com', model.seen[0])
        self.assertNotIn('0000000', model.seen[0])

    def test_invented_or_altered_text_is_dropped_and_reported(self):
        raw = json.loads(json.dumps(RAW))
        raw['experience'][0]['bullets'][1] = 'Write award-winning Terraform modules.'
        with patch.object(Fake, 'ask', return_value=raw):
            p = t.read_cv(Fake(), CV)
        self.assertNotIn('r1b2', t.facts(p))
        self.assertIn('Write award-winning Terraform modules.', p['missed'])
        self.assertTrue(any('Write Terraform modules.' in m for m in p['missed']))


class CheckTests(unittest.TestCase):
    def test_code_check(self):
        names = t.ad_names('We use Datadog and EKS. You know Kubernetes.')
        ok = [('Run 50+ clusters on Amazon EKS.', ['Operate 50+ EKS clusters in AWS']), ('Deliver with Argo CD.', ['ArgoCD pipelines']),
              ('Kubernetes security work.', ['Institutional K8s Security']), ('Built EKS-based platforms.', ['EKS platforms'])]
        for line, evidence in ok: self.assertEqual(t.code_check(line, evidence, names), '', line)
        bad = [('Run 80 clusters.', ['Operate 50+ clusters']), ('Three years of Terraform.', ['Terraform']), ('Monitor with datadog.', ['Monitoring']),
               ('Used Vault daily.', ['Used secrets']), ('Cut costs by 30%.', ['Cut costs'])]
        for line, evidence in bad: self.assertTrue(t.code_check(line, evidence, names), line)

    def draft(self, **kw):
        p, m = profile(), Fake(**kw)
        d = t.write(m, p, JOB)
        t.check(m, m, d, p, JOB)
        return p, d

    def test_only_quotes_from_the_ad_count_and_ids_are_cleaned(self):
        d = t.write(Fake(), profile(), JOB)
        self.assertEqual([(q['id'], q['evidence']) for q in d['requirements']], [('q1', ['r1b2'])])
        self.assertEqual(d['cv']['roles'][0]['lines'][0]['sources'], ['r1b1'])
        self.assertEqual(d['cv']['skills'], [{'group': 'Infrastructure', 'items': ['s2', 's1']}])
        self.assertEqual(d['letter']['contact'], '')

    def test_failures_fall_back_to_the_cv_or_disappear(self):
        p, d = self.draft()
        bullet = d['cv']['roles'][0]['lines'][1]
        self.assertEqual((bullet['text'], bullet['state']), ('Write Terraform modules.', 'original'))
        self.assertIn('Datadog', bullet['rejected'])
        letter = ' '.join(l['text'] for para in d['letter']['paragraphs'] for l in para)
        self.assertNotIn('9 years', letter)
        self.assertIn('9 years', ' '.join(r['rejected'] for r in d['removed']))
        # A job the model skipped is still there, in the CV's own words.
        self.assertEqual(d['cv']['roles'][1]['lines'][0]['text'], 'Security: Deployed Falco for runtime alerts.')

    def test_a_good_repair_is_used(self):
        _, d = self.draft(fixes={'Datadog': 'Write reusable Terraform modules.'})
        self.assertEqual((d['cv']['roles'][0]['lines'][1]['text'], d['cv']['roles'][0]['lines'][1]['state']), ('Write reusable Terraform modules.', 'checked'))

    def test_second_model_can_refuse(self):
        _, d = self.draft(refuse=['tokenwatch: a Go operator'])
        self.assertEqual(d['cv']['projects'][0]['state'], 'original')

    def test_facts_cannot_move_between_jobs(self):
        p, line = profile(), {'sources': ['r2b1']}
        self.assertTrue(t.evidence_for('r1', line, t.facts(p), {})[1])
        self.assertFalse(t.evidence_for('r2', line, t.facts(p), {})[1])
        self.assertTrue(t.evidence_for('summary', {'sources': []}, t.facts(p), {})[1])
        self.assertTrue(t.evidence_for('summary', {'sources': ['q1']}, t.facts(p), {'q1': 'You know Terraform'})[1])

    def test_unanswered_lines_fail(self):
        m = Fake()
        d = t.write(m, profile(), JOB)
        with patch.object(m, 'ask', return_value={'verdicts': []}):
            bad = t.review(m, d, profile(), JOB, '')
        self.assertEqual(len(bad), len(t.lines_of(d)))


TEMPLATE = """Dear team,

I run platforms on AWS. CKNE is in progress.

[Why this role interests me. Two sentences.]

I'd be happy to have a call.

Kind regards,
Alex"""


class TemplateTests(unittest.TestCase):
    def draft(self, sentences, text=TEMPLATE):
        p, m = profile(), Fake()
        ask = m.ask
        m.ask = lambda feature, system, user, schema, *a: ({'contact': '', 'slots': [{'slot': '<slot1>', 'sentences': sentences}]}
                                                  if schema is t.SLOTS_SCHEMA else ask(feature, system, user, schema, *a))
        d = t.write(m, p, JOB, text)
        t.check(m, m, d, p, JOB, text)
        return d, m

    def test_own_words_stay_and_only_the_slot_is_checked(self):
        d, m = self.draft([{'text': 'What interests me is your work with product teams.', 'sources': []}, {'text': 'I ran 90 clusters.', 'sources': ['r1b1']}])
        self.assertEqual([[(l['text'], l['state']) for l in para] for para in d['letter']['paragraphs']], [
            [('I run platforms on AWS.', 'template'), ('CKNE is in progress.', 'template')],
            [('What interests me is your work with product teams.', 'checked')], [("I'd be happy to have a call.", 'template')]])
        self.assertIn('I ran 90 clusters.', [r['rejected'] for r in d['removed']])
        self.assertNotIn('Why this role', ' '.join(t.letter_facts(TEMPLATE).values()))  # an instruction is not a fact

    def test_an_invented_source_does_not_sink_a_true_sentence(self):
        d, _ = self.draft([{'text': 'I run 50+ EKS clusters.', 'sources': ['r1b1', 'q99']}, {'text': 'I ran 90 clusters.', 'sources': ['q99']}])
        self.assertEqual([(l['text'], l['sources']) for l in d['letter']['paragraphs'][1]], [('I run 50+ EKS clusters.', ['r1b1'])])

    def test_ad_names_are_backed_by_the_ad_but_never_prove_the_person(self):
        d, _ = self.draft([{'text': 'What interests me is your use of Datadog.', 'sources': ['q1']},
                           {'text': 'I write Terraform modules for Datadog.', 'sources': ['r1b2', 'q1']}])
        self.assertEqual([l['text'] for l in d['letter']['paragraphs'][1]], ['What interests me is your use of Datadog.'])

    def test_letters_have_no_em_dashes(self):
        for given, wanted in {'I run clusters — mostly EKS — every day.': 'I run clusters, mostly EKS, every day.', 'Safe—and calm.': 'Safe, and calm.',
                              'From 2019–2023, Berlin–London.': 'From 2019-2023, Berlin-London.', 'Two things: — speed —.': 'Two things: speed.', 'At Acme Inc., on-call.': 'At Acme Inc., on-call.',
                              'Calm – and quick -- too.': 'Calm, and quick, too.', '— Yes, on-call.': 'Yes, on-call.', '': ''}.items():
            self.assertEqual(t.no_dashes(given), wanted)
        d, _ = self.draft([{'text': 'What interests me — above all — is your work with product teams.', 'sources': []}])
        self.assertEqual([l['text'] for l in d['letter']['paragraphs'][1]], ['What interests me, above all, is your work with product teams.'])
        p, m = profile(), Fake(fixes={'9 years': 'I run 50+ EKS clusters — calmly.'})  # a repaired sentence too
        d = t.write(m, p, JOB)
        t.check(m, m, d, p, JOB)
        self.assertNotIn('—', ' '.join(l['text'] for area, l in t.lines_of(d) if area == 'letter'))
        self.assertIn('calmly', ' '.join(l['text'] for area, l in t.lines_of(d) if area == 'letter'))
        self.assertEqual(cv_pdf.greeting({'company': 'Pay — Go'}, {}), 'Dear Pay, Go team,')

    def test_an_unfilled_slot_is_an_error(self):
        with self.assertRaises(t.TailorError): self.draft([])

    def test_reading_templates(self):
        self.assertEqual(t.template('I like calm systems. See [my site](https://a.example).'), [])
        self.assertEqual(t.template('Hi there,\nI like it. I want this because [a reason. Be brief].\nSee you.\nBest regards,\nAlex'),
                         [[('I like it.', False), ('I want this because [a reason. Be brief].', True)], [('See you.', False)]])


class PdfTests(unittest.TestCase):
    def test_pdf_holds_every_line_as_text(self):
        p, d = CheckTests().draft()
        record = {'profile': p, 'job': JOB, 'draft': d}
        d['cv']['hidden'] = ['l1']
        text = t.squash(' '.join(page.extract_text() for page in PdfReader(io.BytesIO(cv_pdf.build('both', record))).pages))
        for _, line in t.lines_of(d): self.assertIn(t.squash(line['text']), text)
        for part in ('ALEX EXAMPLE', 'alex@example.com', 'GitHub', 'Acme GmbH', '2020 - 2023', 'Dear Pay Co team', 'CKS'): self.assertIn(t.squash(part), text)
        self.assertNotIn('englishnative', text)
        self.assertEqual(cv_pdf.filename('cv', dict(record, job=dict(JOB, company='A/B "Co"'))), 'Alex Example - CV - A B Co.pdf')

    def test_markup_in_text_is_harmless(self):
        p, d = CheckTests().draft()
        d['cv']['summary'][0]['text'] = 'Uses <b>tags & <a href="x">links</a> \U0001f680'
        self.assertTrue(cv_pdf.build('cv', {'profile': p, 'job': JOB, 'draft': d}).startswith(b'%PDF'))


class Bucket:
    def __init__(self): self.data = {}

    def blob(self, name):
        store = self.data

        class Blob:
            generation = None
            def reload(self):
                if name not in store: raise NotFound(name)
                self.generation = store[name][1]
            def exists(self): return name in store
            def download_as_text(self, **kw):
                if name not in store: raise NotFound(name)
                return store[name][0]
            def upload_from_string(self, data, content_type=None, if_generation_match=None):
                have = store.get(name, (0, 0))[1]
                if if_generation_match is not None and if_generation_match != have: raise PreconditionFailed(name)
                store[name] = (data, have + 1)
                self.generation = have + 1
            def delete(self, **kw):
                if name not in store: raise NotFound(name)
                del store[name]
        return Blob()


class RouteTests(unittest.TestCase):
    def setUp(self):
        import app as dashboard
        self.bucket, self.model = Bucket(), Fake()
        self.addCleanup(patch.stopall)
        patch.object(dashboard, 'bucket', return_value=self.bucket).start()
        patch.object(dashboard, 'read_secret', return_value='key').start()
        patch.object(dashboard, 'ACCESS_TEAM', '').start()
        patch.object(dashboard, 'openrouter_models', return_value={}).start()
        patch.object(t, 'Model', return_value=self.model).start()
        self.job = {'title': 'Senior Platform Engineer', 'company': 'Pay Co', 'url': 'https://x.example/jobs/1', 'description': AD, 'date': '2026-12-20'}
        self.put('digest.json', {'jobs': [self.job]})
        self.c = dashboard.app.test_client()
        with self.c.session_transaction(base_url='https://localhost') as s: s.update(auth=True, csrf='tok')

    def put(self, name, data): self.bucket.blob(name).upload_from_string(json.dumps(data))
    def get(self, path): return self.c.get('/app/applications' + path, base_url='https://localhost')
    def post(self, path, **data): return self.c.post('/app/applications' + path, base_url='https://localhost', data=dict(csrf='tok', **data))

    def tailor(self):
        self.assertEqual(self.post('/cv', text=CV).status_code, 200)
        key = self.post('/new', job=inbox.job_id(self.job)).json['id']
        self.assertEqual(self.get(f'/{key}/cv.pdf').status_code, 404)  # nothing before the check
        self.assertEqual(self.post(f'/{key}/write').status_code, 200)
        self.assertEqual(self.get(f'/{key}/cv.pdf').status_code, 404)
        self.assertEqual(self.post(f'/{key}/check').status_code, 200)
        return key

    def test_needs_login_and_token(self):
        self.assertEqual(self.c.post('/app/applications/cv', base_url='https://localhost', data={'text': CV}).status_code, 403)
        with self.c.session_transaction(base_url='https://localhost') as s: s.clear()
        for path in ('/data', '/0123456789abcdef', '/0123456789abcdef/cv.pdf'): self.assertEqual(self.get(path).status_code, 302)

    def test_from_job_ad_to_pdf(self):
        key = self.tailor()
        self.assertEqual(self.model.features, ['cv-import', 'cv-tailor', 'cover-letter', 'fact-check', 'fact-check-repair'])
        item = self.get('/data').json['items'][0]
        self.assertEqual((item['status'], item['job']), ('ready', inbox.job_id(self.job)))
        pdf = self.get(f'/{key}/both.pdf?download')
        self.assertTrue(pdf.data.startswith(b'%PDF'))
        self.assertIn('Alex Example - Application - Pay Co.pdf', pdf.headers['Content-Disposition'])
        self.assertEqual(pdf.headers['Cache-Control'], 'no-store')
        self.assertNotIn('ad', self.get(f'/{key}').json['job'])

    def test_edits_are_marked_as_the_users_own(self):
        key = self.tailor()
        line = self.get(f'/{key}').json['draft']['cv']['roles'][0]['lines'][0]['id']
        got = self.post(f'/{key}/line', action='edit', line=line, text='My words').json['draft']['cv']['roles'][0]['lines'][0]
        self.assertEqual((got['text'], got['state']), ('My words', 'edited'))
        got = self.post(f'/{key}/line', action='original', line=line).json['draft']['cv']['roles'][0]['lines'][0]
        self.assertEqual((got['text'], got['state']), ('Operate 50+ EKS clusters in AWS with a focus on security.', 'original'))
        for bad in [dict(action='edit', line='nope', text='x'), dict(action='hide', line='r1b1'), dict(action='add', line='r9b9'), dict(action='x', line=line)]:
            self.assertEqual(self.post(f'/{key}/line', **bad).status_code, 400, bad)

    def test_problems_are_explained(self):
        self.assertIn('Upload your CV', self.post('/new', title='x', ad=AD).json['error'])
        self.post('/cv', text=CV)
        self.assertIn('full job ad', self.post('/new', title='x', ad='short').json['error'])
        self.put('digest.json', {'jobs': [{k: v for k, v in self.job.items() if k != 'description'}]})
        self.assertIn('full job ad', self.post('/new', job=inbox.job_id(self.job)).json['error'])
        self.assertEqual(self.post('/new', job=inbox.job_id(self.job), ad=AD).status_code, 200)
        self.assertEqual(self.get('/..%2Fstate').status_code, 404)

    def test_the_cv_can_be_used_without_tailoring(self):
        self.assertEqual(self.get('/cv.pdf').status_code, 404)
        self.post('/cv', text=CV)
        got = self.get('/cv.pdf')
        self.assertIn('Alex Example - CV.pdf', got.headers['Content-Disposition'])
        text = t.squash(' '.join(page.extract_text() for page in PdfReader(io.BytesIO(got.data)).pages))
        profile = json.loads(self.bucket.data['applications/cv.json'][0])['profile']
        for key, fact in t.facts(profile).items():
            if not re.fullmatch(r'r\d+', key): self.assertIn(t.squash(fact), text)
        self.assertEqual(self.model.features, ['cv-import'])  # no AI needed

    def test_a_job_from_somewhere_else_is_recognised_again(self):
        self.post('/cv', text=CV)
        key = self.post('/new', title='SRE', company='Elsewhere', ad=AD, page='ashby:123').json['id']
        data = lambda: self.c.get('/app/autofill/data', base_url='https://localhost').json
        self.assertEqual(data()['others'], [])  # not finished yet
        self.post(f'/{key}/write'), self.post(f'/{key}/check')
        self.assertEqual(data()['others'], [{'id': key, 'title': 'SRE', 'company': 'Elsewhere', 'page': 'ashby:123'}])
        listed = self.tailor()
        self.assertEqual(([o['id'] for o in data()['others']], data()['jobs'][0]['application']), ([key], listed))
        with patch('autofill.suggest', return_value=({}, False)) as suggest:
            self.c.post('/app/autofill/suggest', base_url='https://localhost', data={'csrf': 'tok', 'application': key, 'title': 'Form', 'fields': '[{"id": "f1", "label": "Why us?"}]'})
        self.assertEqual({k: suggest.call_args.args[5][k] for k in ('title', 'company', 'ad')}, {'title': 'SRE', 'company': 'Elsewhere', 'ad': AD.strip()})

    def test_compatibility_is_scored_by_the_ai_and_kept(self):
        key = inbox.job_id(self.job)
        self.assertIn('Upload your CV', self.post('/match', job=key).json['error'])
        self.post('/cv', text=CV)
        self.assertEqual(self.get('/data').json['matches'], {})  # nothing until it is asked for
        events = [json.loads(e[6:]) for e in self.post('/match', job=key).text.split('\n\n') if e.startswith('data: ')]
        self.assertEqual(events[0], {'rating': {'level': 'high', 'score': 74, 'verdict': 'Good on Terraform.'}})  # the score comes first
        got = events[-1]['done']
        self.assertEqual((len(events), got['cost']), (2, 0.02))  # both questions are counted
        self.assertEqual((got['level'], got['score']), ('high', 74))
        # A quote the ad doesn't contain is dropped; a match without a real CV fact counts as missing.
        self.assertEqual([(r['text'], r['match'], r['evidence']) for r in got['requirements']],
                         [('Terraform', 'met', ['Write Terraform modules.']), ('Datadog', 'missing', []), ('Writing', 'missing', [])])
        self.assertFalse(self.get('/data').json['matches'][key]['outdated'])
        saved = json.loads(self.bucket.data['applications/cv.json'][0])
        self.put('applications/cv.json', dict(saved, at='2027-01-01T00:00:00+00:00'))
        self.assertTrue(self.get('/data').json['matches'][key]['outdated'])
        self.assertIn('no longer', self.post('/match', job='nope').json['error'])
        self.post('/forget', what='cv')
        self.assertNotIn('applications/matches.json', self.bucket.data)

    def test_a_failed_compatibility_check_says_why_and_is_not_kept(self):
        self.post('/cv', text=CV)
        for wrong in ([], MATCH['requirements'][:2]):
            with patch.dict(MATCH, requirements=wrong):
                self.assertIn('"error": "This ad says too little', self.post('/match', job=inbox.job_id(self.job)).text)
        with patch.object(compat, 'rate', side_effect=KeyError('score')), self.assertLogs('applications', 'ERROR'):
            self.assertIn('"error": "Something went wrong', self.post('/match', job=inbox.job_id(self.job)).text)
        self.assertEqual(self.get('/data').json['matches'], {})

    def test_a_model_that_must_think_is_asked_again(self):
        sent = []

        def post(url, json, **kw):
            sent.append(json['reasoning']['effort'])
            return MagicMock(ok=len(sent) > 1, status_code=400 if len(sent) == 1 else 200, text='{"error":{"message":"Reasoning is mandatory for this endpoint"}}',
                             json=lambda: {'choices': [{'message': {'content': '{"a": 1}'}}], 'usage': {'cost': 0.001}})
        with patch.object(t.requests, 'post', post):
            self.assertEqual(REAL_MODEL('k', 'x/y', effort='none').ask('compatibility', '', '', {}), {'a': 1})
        self.assertEqual(sent, ['none', 'low'])

    def test_chat_knows_the_cv_and_the_ad_and_is_kept(self):
        url, name, sent = '/chat/' + inbox.job_id(self.job), 'openai/gpt-6-luna', []

        def stream(model, feature, messages, max_tokens):
            sent.append((model.name, feature, messages))
            model.spent = 0.001
            yield from ('You know ', 'Terraform.')
        self.assertIn('Upload your CV', self.post(url, text='Hi', model=name).json['error'])
        self.post('/cv', text=CV)
        with patch.object(t, 'Model', REAL_MODEL), patch.object(REAL_MODEL, 'stream', stream):
            got = self.post(url, text='Do I fit?', model=name).text
            self.assertIn('data: {"text": "Terraform."}', got)
            self.assertIn('"cost": 0.001', got)
            self.post(url, text='And now?', model=name).text
            for bad in (dict(text='', model=name), dict(text='x', model='some/other'), dict(text='x' * 20001, model=name)):
                self.assertEqual(self.post(url, **bad).status_code, 400)
            self.assertIn('no longer', self.post('/chat/nope', text='x', model=name).json['error'])
        system = sent[0][2][0]['content'][0]['text']
        self.assertEqual(sent[0][:2], (name, 'ad-chat'))
        self.assertIn('Write Terraform modules.', system)
        self.assertIn(AD.strip()[:60], system)
        self.assertNotIn('alex@example.com', system)
        self.assertEqual([m['content'] for m in sent[1][2][1:]], ['Do I fit?', 'You know Terraform.', 'And now?'])
        self.assertEqual([m['role'] for m in self.get(url).json['messages']], ['user', 'assistant'] * 2)
        self.post(url + '/clear')
        self.assertEqual(self.get(url).json['messages'], [])

    def test_failed_chat_answers_are_not_kept(self):
        def stream(*a):
            yield 'Half an ans'
            raise t.TailorError('The AI stopped.')
        self.post('/cv', text=CV)
        url = '/chat/' + inbox.job_id(self.job)
        with patch.object(t, 'Model', REAL_MODEL), patch.object(REAL_MODEL, 'stream', stream):
            self.assertIn('data: {"error": "The AI stopped."}', self.post(url, text='Hi', model='openai/gpt-6-luna').text)
        self.assertEqual(self.get(url).json['messages'], [])

    def test_streamed_answers_are_read(self):
        class Reply:
            ok, status_code = True, 200
            def __enter__(self): return self
            def __exit__(self, *a): pass
            def iter_lines(self):
                yield from (b': OPENROUTER PROCESSING', b'', b'data: {"choices":[{"delta":{"content":"H\xc3\xa9"}}]}',
                            b'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"cost":0.002}}', b'data: [DONE]')
        with patch.object(t.requests, 'post', return_value=Reply()):
            model = REAL_MODEL('k', 'x/y')
            self.assertEqual((list(model.stream('ad-chat', [], 10)), model.spent), (['Hé'], 0.002))

    def test_score_bands(self):
        self.assertEqual([compat.level(s) for s in (100, 85, 84, 70, 69, 45, 44, 0)], ['ideal'] * 2 + ['high'] * 2 + ['medium'] * 2 + ['low'] * 2)

    def test_all_jobs_as_csv(self):
        got = self.c.get('/app/jobs.csv', base_url='https://localhost')
        self.assertIn('attachment', got.headers['Content-Disposition'])
        self.assertIn('Senior Platform Engineer', got.text)
        self.assertIn(AD.strip()[:60], got.text)
        with self.c.session_transaction(base_url='https://localhost') as s: s.clear()
        self.assertEqual(self.c.get('/app/jobs.csv', base_url='https://localhost').status_code, 302)

    def test_full_ad_is_served_as_blocks(self):
        path = '/app/ad/' + inbox.job_id(self.job)
        got = self.c.get(path, base_url='https://localhost').json['blocks']
        self.assertEqual(''.join(''.join(b['text'].split()) for b in got).replace('-', '')[:40], ''.join(AD.split()).replace('-', '')[:40])
        self.assertEqual(self.c.get('/app/ad/nope', base_url='https://localhost').status_code, 404)
        self.put('digest.json', {'jobs': [dict(self.job, description='Only a teaser...')]})
        self.assertEqual(self.c.get(path, base_url='https://localhost').json['blocks'], [])
        with self.c.session_transaction(base_url='https://localhost') as s: s.clear()
        self.assertEqual(self.c.get(path, base_url='https://localhost').status_code, 302)

    def test_forget_deletes_everything(self):
        self.tailor()
        self.post('/letter', text='I like calm, reliable systems and clear writing. ' * 6)
        self.post('/forget', what='all')
        self.assertEqual([k for k in self.bucket.data if k.startswith('applications/')], [])

    def test_saved_jobs_keep_their_ad(self):
        key = inbox.job_id(self.job)
        inbox.update(self.bucket, {'id': key, 'folder': 'saved', 'previous': 'inbox'})
        self.put('digest.json', {'jobs': []})
        self.assertEqual(inbox.find(self.bucket, key)['ad'], AD.strip())
        state = json.loads(self.bucket.data['inbox.json'][0])
        self.assertTrue(inbox.entries({}, state)[0]['has_ad'])
        self.assertNotIn('description', inbox.entries({}, state)[0])


class WorkerTests(unittest.TestCase):
    def test_teasers_do_not_count_as_ads(self):
        self.assertEqual(inbox.full_ad('We are hiring a platform engineer who ' * 3 + '...'), '')
        self.assertEqual(inbox.full_ad('word ' * 150 + '...'), '')
        self.assertEqual(inbox.full_ad(None), '')
        self.assertEqual(inbox.full_ad(AD), AD.strip())

    def test_digest_keeps_the_ad_text(self):
        import main
        self.assertEqual(main.public({'title': 'x', 'description': 'y' * 30_000})['description'], 'y' * 20_000)

    def test_cv_model_setting(self):
        self.assertEqual(config.validate({})['cv_model'], 'openai/gpt-6.2-sol')
        for name in ('cv_model', 'match_model'):
            with self.assertRaises(config.ConfigError): config.validate({name: 'nope'})
