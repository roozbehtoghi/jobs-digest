import io
import json
import re
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from google.api_core.exceptions import NotFound

from tests import paths  # noqa: F401
import autofill
import extension_zip
from tests.test_applications import AD, RAW

import cv_tailor

ROOT = Path(__file__).parent.parent
JOB = {'title': 'Senior Platform Engineer', 'company': 'Pay Co', 'ad': AD, 'board': 'LinkedIn'}


class Model:
    """Returns fixed answers and remembers what it was asked."""
    def __init__(self, *replies):
        self.replies, self.spent, self.seen = list(replies), 0.001, []

    def ask(self, feature, system, user, schema, max_tokens=0):
        self.seen.append(user)
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply


def field(i, label, kind='text', options=(), **more):
    return {'id': i, 'label': label, 'help': '', 'type': kind, 'options': list(options), 'max': 0, 'required': True} | more


def said(i, value, basis='cv', *sources):
    return {'id': i, 'values': value if isinstance(value, list) else [value], 'basis': basis, 'sources': list(sources)}


class SuggestTests(unittest.TestCase):
    def setUp(self):
        with patch.object(cv_tailor.Model, 'ask', return_value=RAW):
            from tests.test_applications import CV
            self.profile = cv_tailor.split_cv(cv_tailor.Model('k', 'm'), CV, ['https://github.com/alex', 'https://www.linkedin.com/in/alex'])

    def ask(self, fields, answers, audit=None, saved=None, memory=(), job=JOB):
        self.writer = Model({'answers': answers})
        self.checker = Model(audit or {'verdicts': []})
        return autofill.suggest(self.writer, self.checker, self.profile, autofill.person(self.profile, saved or {}), list(memory), job, fields)

    def test_a_country_is_not_a_city(self):
        for line, found in (('Germany (Citizen)', ('', 'Germany')), ('Berlin, Germany', ('Berlin', 'Germany')), ('Berlin', ('Berlin', '')), ('Köln, Deutschland', ('Köln', 'Germany')),
                            ('Remote, UK', ('', 'United Kingdom')), ('', ('', ''))):
            self.assertEqual(autofill.place(line), found, line)

    def test_details_come_from_the_cv_and_saved_answers_win(self):
        me = autofill.person(self.profile, {'city': 'Hamburg', 'notice': '3 months', 'phone': '', 'odd': 'x'})
        self.assertEqual((me['first_name'], me['last_name'], me['email'], me['city']), ('Alex', 'Example', 'alex@example.com', 'Hamburg'))
        self.assertEqual((me['github'], me['linkedin']), ('https://github.com/alex', 'https://www.linkedin.com/in/alex'))
        self.assertEqual((me['company'], me['phone'], me['notice']), ('Acme GmbH', '+49 170 0000000', '3 months'))
        self.assertNotIn('odd', me)

    def test_contact_details_never_reach_the_model(self):
        self.ask([field('f1', 'Why us?', 'long')], [])
        for secret in ('alex@example.com', '0000000', 'github.com/alex', 'linkedin.com/in'):
            self.assertNotIn(secret, self.writer.seen[0])

    def test_personal_questions_and_declarations_are_not_even_asked(self):
        labels = ['What gender do you identify as?', 'Veteran Status', 'Are you Hispanic/Latino?', 'Disability Status', 'What is your age range?', 'Pronouns',
                  'I agree to the privacy policy', 'I hereby consent to data processing', 'Do you need any adjustments for the interview?']
        fields = [field(f'f{i}', label, 'choice', ['Yes', 'No']) for i, label in enumerate(labels)]
        answers, _ = self.ask(fields, [said(f['id'], 'Yes', 'cv', 'r1b1') for f in fields])
        self.assertEqual(answers, {})
        self.assertEqual(self.writer.seen, [])
        # A model that answers one anyway is ignored.
        answers, _ = self.ask([field('f1', 'Know Terraform?', 'choice', ['Yes', 'No']), fields[0] | {'id': 'g'}], [said('g', 'Yes', 'cv', 'r1b1')])
        self.assertEqual(answers, {})
        self.assertNotIn('gender', self.writer.seen[0])

    def test_ordinary_questions_are_not_taken_for_personal_ones(self):
        for label in ('Do you have experience with Kubernetes?', 'Which languages do you speak?', 'How many years have you managed platforms?', 'Why do you want to work here?',
                      'We meet in person twice a year. Can you travel?'):
            self.assertEqual(autofill.private(field('f', label, help='Tell us if you need adjustments. See our privacy policy.')), '', label)

    def test_permits_and_pay_need_a_saved_answer(self):
        fields = [field('f1', 'Will you require visa sponsorship?', 'choice', ['Yes', 'No']), field('f2', 'What is your salary expectation?', 'number'),
                  field('f3', 'Are you legally authorized to work in the UK?', 'choice', ['Yes', 'No']), field('f4', 'Have you previously worked at Pay Co?', 'choice', ['Yes', 'No'])]
        guesses = [said('f1', 'No', 'cv', 'r1b1'), said('f2', '90000', 'cv', 'r1b1'), said('f3', 'Yes', 'saved', 'a_made_up'), said('f4', 'No', 'cv', 'r1')]
        self.assertEqual(self.ask(fields, guesses)[0], {})
        answers, _ = self.ask(fields, [said('f1', 'no', 'saved', 'a_work_countries'), said('f2', '85,000 EUR', 'saved', 'a_salary')],
                              saved={'work_countries': 'EU', 'salary': '85,000 EUR'})
        self.assertEqual((answers['f1']['values'], answers['f1']['basis']), (['No'], 'saved'))
        self.assertEqual(answers['f2']['values'], ['85000'])
        self.assertIn('country of the job', answers['f1']['check'])  # always looked at by the user
        self.assertEqual(answers['f2']['check'], '')

    def test_the_model_knows_where_the_job_is(self):
        self.ask([field('f1', 'Why us?', 'long')], [], job=JOB | {'location': 'Milan, Italy'})
        self.assertIn('Job location: Milan, Italy', self.writer.seen[0])

    def test_choices_must_be_on_the_form_and_have_a_source(self):
        pick = field('f1', 'Do you know Terraform?', 'choice', ['Yes', 'No'])
        self.assertEqual(self.ask([pick], [said('f1', 'Expert', 'cv', 'r1b2')])[0], {})
        self.assertEqual(self.ask([pick], [said('f1', 'Yes', 'cv')])[0], {})
        self.assertEqual(self.ask([pick], [said('f1', 'Yes', 'unknown', 'r1b2')])[0], {})
        self.assertEqual(self.ask([pick], [said('f1', ['Yes', 'No'], 'cv', '[r1b2]')])[0]['f1']['values'], ['Yes'])
        many = field('f1', 'Which do you use?', 'multi', ['Terraform', 'Pulumi', 'ArgoCD'])
        self.assertEqual(self.ask([many], [said('f1', ['ArgoCD', 'Terraform', 'Chef'], 'cv', 's1', 's2')])[0]['f1']['values'], ['ArgoCD', 'Terraform'])

    def test_written_texts_are_checked_twice(self):
        ask = [field('f1', 'Tell us about your work', 'long')]
        good, _ = self.ask(ask, [said('f1', 'At Acme I operate 50+ EKS clusters in AWS. There I’ve written Terraform modules and I’m on EKS.', 'written', 'r1b1', 'r1b2')])
        self.assertEqual((good['f1']['basis'], good['f1']['check']), ('written', ''))
        self.assertIn('Platform Engineer, Acme GmbH, 2024 - Present', good['f1']['sources'])  # the job behind a fact proves its dates
        wrong, _ = self.ask(ask, [said('f1', 'I operate 90 EKS clusters.', 'written', 'r1b1')])
        self.assertIn('90', wrong['f1']['check'])
        self.assertEqual(self.checker.seen, [])  # code already found the problem
        judged, _ = self.ask(ask, [said('f1', 'I led the EKS clusters.', 'written', 'r1b1')], {'verdicts': [{'id': 'f1', 'verdict': 'overstated', 'problem': '"led" goes too far'}]})
        self.assertEqual(judged['f1']['check'], '"led" goes too far')
        self.checker = Model(cv_tailor.TailorError('down'))
        down = {'f1': {'basis': 'written', 'check': '', 'values': ['x'], 'sources': []}}
        autofill.audit(self.checker, down, AD)
        self.assertIn('Not double-checked', down['f1']['check'])

    def test_gaps_and_calculated_years_are_pointed_out(self):
        answers, _ = self.ask([field('f1', 'Tell us a story', 'long'), field('f2', 'How many years of AWS experience do you have?')],
                              [said('f1', 'I operate EKS clusters. [What went wrong]', 'written', 'r1b1'), said('f2', '7', 'cv', 'r1', 'r2')])
        self.assertIn('square brackets', answers['f1']['check'])
        self.assertIn('dates in your CV', answers['f2']['check'])

    def test_nothing_is_written_for_employers_who_ask_for_own_words(self):
        for rule in ('I agree to use only my own words', 'Please answer without using AI tools', 'Do not use ChatGPT for these questions'):
            answers, own = self.ask([field('f1', rule, 'choice', ['Yes', 'No']), field('f2', 'Describe your work', 'long'), field('f3', 'Do you know Terraform?', 'choice', ['Yes', 'No'])],
                                    [said('f2', 'I operate EKS clusters.', 'written', 'r1b1'), said('f3', 'Yes', 'cv', 'r1b2')])
            self.assertTrue(own, rule)
            self.assertEqual(list(answers), ['f3'], rule)
        for fine in ('Describe your experience with AI tools', 'Tell us about a time an AI tool changed how you work'):
            self.assertFalse(autofill.OWN_WORDS.search(fine), fine)

    def test_privacy_notices_are_told_apart_from_other_promises(self):
        yes = [('I consent to Pay Co processing my personal data provided in this application in accordance with the GDPR', 'tick', ['Confirm']),
               ('Data Consent', 'choice', ['I agree']), ('Please confirm that you have read and agree to our Recruitment Privacy Notice', 'choice', ['Yes, I agree', 'No']),
               ("By selecting 'I acknowledge', you confirm that you have read our Candidate Privacy Statement", 'choice', ['I acknowledge']),
               ('Datenschutz: Ich habe die Hinweise gelesen (read)', 'choice', ['Nein', 'Ja'])]
        for label, kind, options in yes:
            self.assertIn(autofill.agree(field('f', label, kind, options)), ('Confirm', 'I agree', 'Yes, I agree', 'I acknowledge', 'Ja'), label)
        ashby = field('f', 'Data Consent', 'choice', ['I agree', 'No, I do not agree'],
                      help='Do you agree to allow Faculty AI to contact you about job opportunities for up to 1 year? Recruiting Privacy Policy')
        self.assertEqual(autofill.agree(ashby), 'I agree')
        no = [('I certify that my answers are true and I accept the privacy policy', 'tick', ['Yes']), ('I agree to use only my own words', 'choice', ['Yes']),
              ('I agree to the privacy policy and to answer without using AI', 'choice', ['Yes']),
              ('Pay Co may use my personal data for marketing', 'tick', ['Yes']), ('I consent to the recording of my interview', 'tick', ['Yes']),
              ('Do you have experience with data protection?', 'choice', ['Yes', 'No']), ('I consent to the processing of my disability data', 'tick', ['Yes']),
              ('Do you agree to our privacy notice?', 'choice', ['I do not agree', 'Yes, but not for marketing']), ('I agree to the terms of employment', 'tick', ['Yes'])]
        for label, kind, options in no:
            self.assertEqual(autofill.agree(field('f', label, kind, options)), '', label)

    def test_saved_pronouns_are_given_only_where_they_fit(self):
        lever = ['He/him', 'She/her', 'They/them', 'Xe/xem', 'Use name only', 'Custom']
        for saved, label, kind, options, want in (
                ('they/them', 'What are your preferred pronouns?', 'choice', ['She/Her', 'He/Him', 'They/Them', 'Prefer not to say'], ['They/Them']),
                ('she', 'Gender pronouns', 'choice', ['He/him/his', 'She/her/hers'], ['She/her/hers']), ('xe/xem', 'Pronouns', 'multi', lever, ['Xe/xem']),
                ('he/they', 'Pronouns', 'multi', lever, ['He/him', 'They/them']), ('he/they', 'Pronouns', 'choice', lever, []), ('he/him', 'Pronouns', 'choice', ['He/They', 'She/her'], []),
                ('she/her', 'Your pronouns', 'text', [], ['she/her']), ('', 'Pronouns', 'multi', lever, []), ('ze/zir', 'Pronouns', 'multi', lever, []),
                ('he/him', 'Gender identity and pronouns', 'text', [], []), ('he/him', 'What is your gender?', 'choice', ['He/him'], [])):
            self.assertEqual(autofill.pronouns(field('f', label, kind, options), saved), want, (saved, label))

    def test_long_texts_end_at_a_sentence(self):
        self.assertEqual(autofill.fit('One two. Three four. Five six seven.', 24), 'One two. Three four.')
        self.assertEqual(autofill.fit('No sentence end here at all', 10), '')

    def test_board_names(self):
        self.assertEqual([autofill.board_name(b) for b in ('linkedin', 'remote:jobicy', 'arbeitnow', None)], ['LinkedIn', 'Jobicy', 'Arbeitnow', ''])


class WebTests(unittest.TestCase):
    ORIGIN = {'Origin': 'chrome-extension://abcdefgh'}

    def setUp(self):
        import app
        self.files = {}
        files = self.files

        class Blob:
            generation = 1

            def __init__(self, name): self.name = name

            def reload(self):
                if self.name not in files:
                    raise NotFound(self.name)

            def download_as_text(self, **kw):
                self.reload()
                return files[self.name]

            def upload_from_string(self, data, **kw): files[self.name] = data
        store = type('Bucket', (), {'blob': lambda self, name: Blob(name)})()
        for name, value in (('bucket', lambda: store), ('access_on', lambda: True), ('access_email', lambda token: 'me@example.com' if token == 'good' else None)):
            patcher = patch.object(app, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.c = app.app.test_client()
        # Cloudflare Access sends the first header, Google's Identity-Aware Proxy (used by some copies of this project) the second.
        self.login = {'Cf-Access-Jwt-Assertion': 'good', 'X-Goog-IAP-JWT-Assertion': 'good'}
        files['digest.json'] = json.dumps({'jobs': [{'title': 'SRE', 'company': 'Pay Co', 'url': 'https://example.com/1', 'board': 'linkedin', 'description': AD}]})

    def call(self, path, **form):
        opts = {'headers': {**self.login, **self.ORIGIN}, 'base_url': 'https://jobs.example.com'}
        return self.c.post(path, data=form, **opts) if form else self.c.get(path, **opts)

    def test_the_extension_reads_saves_and_moves_a_job(self):
        data = self.call('/app/autofill/data').get_json()
        job, token = data['jobs'][0], data['csrf']
        self.assertEqual((job['title'], job['folder'], job['has_ad'], job['application'], data['has_cv']), ('SRE', 'inbox', True, '', False))
        self.assertEqual(self.call('/app/autofill/answers', csrf=token, notice=' 3  months ', nonsense='x').status_code, 200)
        self.assertEqual(self.call('/app/autofill/remember', csrf=token, q='Why Go?', a='It is simple.').status_code, 200)
        self.assertEqual(self.call('/app/autofill/remember', csrf=token, q='Your gender?', a='x').status_code, 400)
        data = self.call('/app/autofill/data').get_json()
        self.assertEqual((data['saved'], data['memory']), ({'notice': '3 months'}, [{'q': 'Why Go?', 'a': 'It is simple.'}]))
        self.call('/app/autofill/remember', csrf=token, q='why go', a='')
        self.assertEqual(self.call('/app/autofill/data').get_json()['memory'], [])
        self.assertEqual(self.call('/app/inbox', csrf=token, id=job['id'], previous='inbox', folder='applied').status_code, 200)
        self.assertEqual(self.call('/app/autofill/data').get_json()['jobs'][0]['folder'], 'applied')
        self.assertIn('CV', self.call('/app/autofill/suggest', csrf=token, fields='[]').get_json()['error'])

    def test_privacy_notices_are_agreed_to_only_if_switched_on(self):
        with patch.object(cv_tailor.Model, 'ask', return_value=RAW):
            from tests.test_applications import CV
            self.files['applications/cv.json'] = json.dumps({'profile': cv_tailor.split_cv(cv_tailor.Model('k', 'm'), CV, [])})
        import app
        fields = json.dumps([field('f1', 'I agree to the privacy policy', 'tick', ['I agree']), field('f2', 'I certify that all is true', 'tick', ['Yes']), field('f3', 'Pronouns', 'choice', ['She/her', 'He/him'])])
        token = self.call('/app/autofill/data').get_json()['csrf']
        with patch.object(app, 'read_secret', return_value='key'):
            off = self.call('/app/autofill/suggest', csrf=token, fields=fields).get_json()
            self.call('/app/autofill/answers', csrf=token, privacy='yes', pronouns='she/her')
            on = self.call('/app/autofill/suggest', csrf=token, fields=fields).get_json()
        self.assertEqual((off['answers'], off['left']), ({}, {'f1': 'consent', 'f2': 'consent', 'f3': 'private'}))
        self.assertEqual((on['answers']['f1']['values'], on['answers']['f1']['basis'], on['left']), (['I agree'], 'agreed', {'f2': 'consent'}))
        self.assertEqual(on['answers']['f3']['values'], ['She/her'])

    def test_the_extension_can_be_downloaded(self):
        got = self.call('/app/autofill/extension.zip')
        self.assertEqual((got.status_code, got.mimetype), (200, 'application/zip'))
        with zipfile.ZipFile(io.BytesIO(got.data)) as z:
            manifest = json.loads(z.read('jobmaster-autofill/manifest.json'))
            self.assertEqual({n.split('/')[0] for n in z.namelist()}, {'jobmaster-autofill'})
        self.assertIn(manifest['version'], got.headers['Content-Disposition'])
        self.assertEqual(self.call('/app/autofill/data').get_json()['extension'], manifest['version'])
        self.assertEqual(extension_zip.build(), got.data)  # the release has the same bytes
        self.login = {}
        self.assertEqual(self.call('/app/autofill/extension.zip').status_code, 403)

    def test_login_and_token_are_still_needed(self):
        self.assertEqual(self.call('/app/autofill/answers', csrf='wrong', notice='x').status_code, 403)
        self.ORIGIN = {'Origin': 'https://evil.example'}
        token = self.call('/app/autofill/data').get_json()['csrf']
        self.assertEqual(self.call('/app/autofill/answers', csrf=token, notice='x').status_code, 403)
        self.assertNotIn('Access-Control-Allow-Origin', self.call('/app/autofill/data').headers)
        self.login = {}
        self.assertEqual(self.call('/app/autofill/data').status_code, 403)
        self.assertNotIn('applications/answers.json', self.files)


class ExtensionTests(unittest.TestCase):
    """The extension is shared by everyone who runs their own JobMaster."""
    def test_it_belongs_to_nobody_in_particular(self):
        for file in (ROOT / 'dashboard/extension').rglob('*'):
            if file.suffix in ('.js', '.json', '.html', '.css', '.md'):
                self.assertNotRegex(file.read_text(), r'(?i)didi|rooz|yadid|run\.app/', file.name)

    def test_it_asks_for_little_and_never_submits(self):
        manifest = json.loads((ROOT / 'dashboard/extension/manifest.json').read_text())
        self.assertEqual(set(manifest['permissions']), {'sidePanel', 'storage', 'unlimitedStorage', 'scripting', 'activeTab'})
        self.assertNotIn('https://*/*', manifest['host_permissions'])
        code = ''.join(f.read_text() for f in (ROOT / 'dashboard/extension').glob('*.js'))
        self.assertNotRegex(code, r'\.(submit|requestSubmit)\(|innerHTML = (?!`)|eval\(')

    def test_the_settings_page_has_every_standard_answer(self):
        keys = set(re.findall(r"\['(\w+)', '", (ROOT / 'dashboard/extension/setup.js').read_text().split('const GROUPS')[1].split('function')[0]))
        self.assertEqual(keys, set(autofill.STANDARD))


if __name__ == '__main__':
    unittest.main()
