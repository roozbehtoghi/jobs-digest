import json
import unittest
from unittest.mock import MagicMock, patch

from tests import paths  # noqa: F401
import digest_email
import employer
import inbox
import main

AD = ' '.join(f'We run cluster number {i} for the {i} payment teams and keep service{i} healthy with Terraform{i}.' for i in range(12))
OTHER = ' '.join(f'Our sales group {i} sells product{i} to customers in region{i} every single quarter{i}.' for i in range(12))


def job(**kw):
    return dict({'title': 'Senior Platform Engineer (m/f/d)', 'company': 'Pay & Go GmbH', 'location': 'Berlin', 'url': 'https://www.linkedin.com/jobs/view/1',
                 'description': AD, 'date': '2026-12-20', 'countries': ['DE']}, **kw)


def web(pages, asked=None):
    def get(url, **kw):
        if asked is not None:
            asked.append(url)
        body = pages.get(url)
        return MagicMock(status_code=404 if body is None else 200, json=lambda: body, content=body if isinstance(body, bytes) else b'')
    return patch.object(employer.requests, 'get', side_effect=get)


class EmployerTests(unittest.TestCase):
    def ashby(self, *rows):
        jobs = [{'title': t, 'location': place, 'jobUrl': link, 'descriptionPlain': text} for t, place, link, text in rows]
        return {'https://api.ashbyhq.com/posting-api/job-board/payandgo': {'jobs': jobs}, **{r[2]: {} for r in rows}}

    def link(self, pages, **kw):
        jobs = [job(**kw)]
        with web(pages):
            employer.add_links(jobs)
        return jobs[0]['employer_url']

    def test_the_same_ad_is_found_and_the_right_city_wins(self):
        rows = [('Senior Platform Engineer', 'London', 'https://a.example/1', AD), ('Senior Platform Engineer', 'Berlin', 'https://a.example/2', '<p>' + AD + '</p> Apply now.'),
                ('Office Manager', 'Berlin', 'https://a.example/3', AD)]
        self.assertEqual(self.link(self.ashby(*rows)), 'https://a.example/2')

    def test_a_guess_is_never_good_enough(self):
        same = 'Senior Platform Engineer'
        self.assertEqual(self.link(self.ashby((same, 'Berlin', 'https://a.example/1', OTHER))), '')  # another company with this name
        self.assertEqual(self.link(self.ashby((same, 'Berlin', 'https://a.example/1', AD)), description=AD[:150]), '')  # a teaser proves nothing
        self.assertEqual(self.link(self.ashby(('Data Analyst', 'Berlin', 'https://a.example/1', AD))), '')
        self.assertEqual(self.link(self.ashby((same, 'Berlin', 'javascript:alert(1)', AD))), '')
        pages = self.ashby((same, 'Berlin', 'https://a.example/1', AD))
        del pages['https://a.example/1']  # listed, but the page does not exist
        self.assertEqual(self.link(pages), '')

    def test_the_website_names_the_employer_and_long_ads_are_loaded_only_for_the_title(self):
        base, asked = 'https://boards-api.greenhouse.io/v1/boards/paycorp/jobs', []
        pages = {base: {'jobs': [{'id': 1, 'title': 'Senior Platform Engineer', 'location': {'name': 'Berlin'}, 'absolute_url': 'https://b.example/1'},
                                 {'id': 2, 'title': 'Chef', 'absolute_url': 'https://b.example/2'}]},
                 base + '/1': {'content': '&lt;p&gt;' + AD + '&lt;/p&gt;'}, 'https://b.example/1': {}}
        jobs = [job(company_site='https://www.paycorp.com/'), job(employer_url='')]
        with web(pages, asked):
            employer.add_links(jobs)
            self.assertEqual([j['employer_url'] for j in jobs], ['https://b.example/1', ''])
            self.assertNotIn(base + '/2', asked)
            asked.clear()
            employer.add_links(jobs)  # looked up once, not in every run
        self.assertEqual(asked, [])

    def test_personio_has_one_list_per_language(self):
        xml = lambda text: f'<workzag-jobs><position><id>7</id><office>Berlin</office><name>Senior Platform Engineer</name><jobDescriptions><jobDescription><value>{text}</value></jobDescription></jobDescriptions></position></workzag-jobs>'.encode()
        base = 'https://pay-and-go.jobs.personio.de/'
        self.assertEqual(self.link({base + 'xml?language=en': xml(''), base + 'xml?language=de': xml(AD), base + 'job/7': {}}), base + 'job/7')

    def test_recruitee_links_do_not_depend_on_the_employers_site(self):
        base = 'https://payandgo.recruitee.com/'
        offer = {'title': 'Senior Platform Engineer', 'location': 'Berlin', 'slug': 'spe', 'careers_url': 'https://broken.example/o/spe', 'description': AD}
        self.assertEqual(self.link({base + 'api/offers/': {'offers': [offer]}, base + 'o/spe': {}}), base + 'o/spe')

    def test_names_with_and_without_endings(self):
        names = lambda company, **kw: employer.names(dict(company=company, **kw))
        self.assertEqual(names('Pay & Co. GmbH'), ['pay', 'payandcogmbh', 'pay-and-co-gmbh'])
        self.assertEqual(names('saas.group'), ['saasgroup', 'saas-group', 'saas'])
        self.assertEqual(names('Avelios Medical (UK) Ltd'), ['aveliosmedical', 'avelios-medical', 'aveliosmedicalltd', 'avelios-medical-ltd', 'avelios'])
        self.assertEqual(names('Halian | Managed Services', company_site='https://www.halian.ae/x'), ['halian'])
        self.assertEqual(names(''), [])

    def test_problems_never_stop_a_digest(self):
        jobs = [job()]
        busy = MagicMock(status_code=429)
        for trouble in ({'side_effect': employer.requests.ConnectionError()}, {'return_value': busy}):
            with patch.object(employer.requests, 'get', **trouble), patch.object(employer.time, 'sleep'):
                main.link_employers(jobs)
            self.assertIsNone(jobs[0]['employer_url'])  # not the same as "there is none": asked again in the next run
        self.assertEqual(digest_email.link(main.public(jobs[0])), job()['url'])
        with patch.object(employer, 'add_links', side_effect=RuntimeError), self.assertLogs('digest', 'ERROR'):
            main.link_employers(jobs)

    def test_the_email_and_the_inbox_use_the_direct_link(self):
        direct = main.public(job(employer_url='https://a.example/2'))
        self.assertEqual((digest_email.link(direct), digest_email.link(job())), ('https://a.example/2', job()['url']))
        shown = inbox.snapshot(direct)
        self.assertEqual((shown['employer_url'], shown['url']), ('https://a.example/2', job()['url']))
        self.assertEqual(inbox.job_id(direct), inbox.job_id(job()))  # decisions about the job stay with it
        self.assertEqual(inbox.snapshot(job(employer_url='javascript:x'))['employer_url'], '')


if __name__ == '__main__':
    unittest.main()
