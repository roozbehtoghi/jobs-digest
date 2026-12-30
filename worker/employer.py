"""Finds the employer's own application page for a job that a board such as LinkedIn or Indeed listed.

Many employers publish their openings through a hiring system with a free public list. This guesses the employer's name there, looks
for the same title and compares the ad texts. Only a posting with the same text counts; otherwise the job keeps the board's link.
No AI and no scraping, and nothing but the guessed name is sent.
"""
import html
import logging
import re
import threading
import time
import xml.etree.ElementTree as ET
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote, urlsplit

import requests

from identity import LEGAL_FORMS, clean

LOG = logging.getLogger('digest.employer')
TIMEOUT = 8
WORKERS = 12
TRIES = 3
AT_ONCE = defaultdict(lambda: threading.Semaphore(4))  # per site: they refuse callers who ask faster
MIN_TITLE, MIN_TEXT = 0.6, 0.5  # share of words, and of runs of four words, that both postings have
NOISE = {'m', 'w', 'f', 'd', 'x', 'h', 'mwd', 'all', 'genders', 'remote'}


class Unanswered(Exception):
    """The site was too busy or could not be reached, which says nothing about the job."""


def _ask(url, **kw):
    site = '.'.join((urlsplit(url).hostname or '').split('.')[-2:])
    for attempt in range(TRIES):
        if attempt:
            time.sleep(1.5 * attempt)
        try:
            with AT_ONCE[site]:
                r = requests.get(url, timeout=TIMEOUT, headers={'User-Agent': 'Mozilla/5.0 (jobs-digest)'}, **kw)
        except requests.RequestException:
            continue
        if r.status_code != 429 and r.status_code < 500:
            return r
    raise Unanswered(site)


def _get(url, as_json=True):
    r = _ask(url, allow_redirects=False)
    if r.status_code != 200:
        return None
    return r.json() if as_json else r.content


def _plain(text):
    return re.sub(r'<[^>]+>', ' ', html.unescape(html.unescape(text or '')))


# Each lists an employer's openings as (title, location, link, text). text may be a function, for lists without the ads.

def greenhouse(name):
    jobs = (_get(f'https://boards-api.greenhouse.io/v1/boards/{name}/jobs') or {}).get('jobs', [])
    return [(j['title'], (j.get('location') or {}).get('name'), j['absolute_url'],
             lambda i=j['id']: (_get(f'https://boards-api.greenhouse.io/v1/boards/{name}/jobs/{i}') or {}).get('content')) for j in jobs]


def ashby(name):
    jobs = (_get(f'https://api.ashbyhq.com/posting-api/job-board/{name}') or {}).get('jobs', [])
    return [(j['title'], j.get('location'), j['jobUrl'], j.get('descriptionPlain')) for j in jobs]


def lever(name):
    jobs = _get(f'https://api.lever.co/v0/postings/{name}?mode=json') or _get(f'https://api.eu.lever.co/v0/postings/{name}?mode=json') or []
    return [(j['text'], (j.get('categories') or {}).get('location'), j['hostedUrl'],
             ' '.join([j.get('descriptionPlain') or '', *(f"{l['text']} {l['content']}" for l in j.get('lists') or []), j.get('additionalPlain') or ''])) for j in jobs]


def smartrecruiters(name):
    base = f'https://api.smartrecruiters.com/v1/companies/{name}/postings'

    def ad(i):
        sections = (((_get(f'{base}/{i}') or {}).get('jobAd') or {}).get('sections') or {}).values()
        return ' '.join(s.get('text') or '' for s in sections if isinstance(s, dict))
    jobs = (_get(f'{base}?limit=100') or {}).get('content', [])
    return [(j['name'], (j.get('location') or {}).get('city'), f"https://jobs.smartrecruiters.com/{j['company']['identifier']}/{j['id']}", lambda i=j['id']: ad(i)) for j in jobs]


def recruitee(name):
    jobs = (_get(f'https://{name}.recruitee.com/api/offers/') or {}).get('offers', [])
    # Not careers_url: that is the employer's own site, which some let break.
    return [(j['title'], j.get('location'), f"https://{name}.recruitee.com/o/{j['slug']}", f"{j.get('description')} {j.get('requirements')}") for j in jobs]


def personio(name):
    out = []
    for language in ('en', 'de'):  # an ad that exists in one language is empty in the other
        raw = _get(f'https://{name}.jobs.personio.de/xml?language={language}', as_json=False)
        if not raw or b'<!DOCTYPE' in raw[:300]:
            break
        out += [(p.findtext('name') or '', p.findtext('office'), f"https://{name}.jobs.personio.de/job/{p.findtext('id')}",
                 ' '.join(v.text or '' for v in p.iter('value'))) for p in ET.fromstring(raw).iter('position')]
    return out


def pinpoint(name):
    jobs = (_get(f'https://{name}.pinpointhq.com/postings.json') or {}).get('data', [])
    return [(j['title'], (j.get('location') or {}).get('name'), j['url'],
             ' '.join(j.get(k) or '' for k in ('description', 'key_responsibilities', 'skills_knowledge_expertise', 'benefits'))) for j in jobs]


SYSTEMS = (greenhouse, ashby, lever, smartrecruiters, recruitee, personio, pinpoint)


def names(job):
    """What the employer may be called in a hiring system, best guess first."""
    out = []
    site = (urlsplit(job.get('company_site') or '').hostname or '').removeprefix('www.')
    if site:
        out.append(site.split('.')[0])
    full = re.findall(r'[a-z0-9]+', re.sub(r'\([^)]*\)|[|•].*|\s[-–]\s.*', ' ', clean(job.get('company'))).replace('&', ' and '))

    def without(endings):
        words = list(full)
        while len(words) > 1 and words[-1] in endings:
            words.pop()
        return words
    words = without(LEGAL_FORMS | {'group', 'the', 'and'})
    # "saas.group" is saasgroup there and "Reach plc" is reachplc, while most others leave such endings out.
    for version in (without(LEGAL_FORMS | {'and'}), words, full):
        out += [''.join(version), '-'.join(version)]
    if words and len(words[0]) > 3:
        out.append(words[0])
    return [n for n in dict.fromkeys(out) if len(n) > 1]


def _words(title):
    return set(re.findall(r'[a-z0-9+#]+', clean(title))) - NOISE


def _alike(a, b):
    a, b = _words(a), _words(b)
    return 2 * len(a & b) / (len(a) + len(b)) if a and b else 0


def _runs(text):
    words = re.findall(r'\w+', clean(_plain(text)))
    return {' '.join(words[i:i + 4]) for i in range(len(words) - 3)}


def same_text(a, b):
    """How much of the shorter ad is in the other one, 0 to 1. A teaser proves nothing."""
    a, b = _runs(a), _runs(b)
    return len(a & b) / min(len(a), len(b)) if min(len(a), len(b)) >= 60 else 0


def _gone(link):
    """Some employers list jobs without showing them on the hiring system's own page."""
    return _ask(link, stream=True).status_code in (404, 410)


def pick(job, postings):
    """The link of the posting that is this job, or ''."""
    ranked = sorted(((_alike(job['title'], title), _alike(job.get('location'), place), link, text) for title, place, link, text in postings),
                    key=lambda p: (-p[0], -p[1]))
    best = (0, 0, 0, '')
    for title, place, link, text in [p for p in ranked if p[0] >= MIN_TITLE][:5]:
        shared = same_text(job.get('description'), text() if callable(text) else text)
        if shared >= MIN_TEXT and link.startswith('https://'):
            best = max(best, (title, place, shared, link))
    return '' if best[3] and _gone(best[3]) else best[3]


def find(jobs):
    """Look for one employer's jobs. Returns one link per job: '' if there is none, None if a site did not answer."""
    links, nothing = [None] * len(jobs), ''
    for name in dict.fromkeys(n for j in jobs for n in names(j)):
        for system in SYSTEMS:
            try:
                postings = system(quote(name))
                for i, job in enumerate(jobs):
                    links[i] = links[i] or pick(job, postings) or None
            except Unanswered as exc:
                LOG.info('No answer from %s about %s', exc, name)
                nothing = None
            except (ValueError, KeyError, TypeError, AttributeError, ET.ParseError):  # not the list we know
                continue
            if all(links):
                return links
    return [link or nothing for link in links]


def add_links(jobs):
    """Set employer_url on every job that has none yet: the employer's page, '' if there is none, or None to ask again in the next run."""
    groups = {}
    for job in jobs:
        if job.get('employer_url') is None:
            groups.setdefault(clean(job.get('company')), []).append(job)
    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        for group, links in zip(groups.values(), pool.map(find, groups.values())):
            for job, link in zip(group, links):
                job['employer_url'] = link
    asked = [j['employer_url'] for g in groups.values() for j in g]
    LOG.info('Employer pages: %s of %s jobs, %s to ask again', sum(map(bool, asked)), len(asked), asked.count(None))
