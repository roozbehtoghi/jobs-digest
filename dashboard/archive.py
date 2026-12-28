"""Every relevant job of the last six months with its full ad, as one CSV for the user's own analysis."""
import csv
import datetime as dt
import io
import json

from google.api_core.exceptions import NotFound

import config
import inbox

JOB = ['title', 'company', 'location', 'country', 'countries', 'board', 'also_on', 'date', 'found', 'workplace', 'job_type', 'salary', 'url', 'employer_url',
       'score', 'reasons', 'flags']
AI = ['fit_score', 'seniority', 'employment', 'fully_remote', 'office_days_month', 'office_travel', 'country_ok', 'ad_language', 'other_language',
      'clearance', 'salary', 'summary', 'why', 'concerns']
COLUMNS = ['id', 'folder', *JOB, *('ai_' + k for k in AI), 'description']


def read(bucket, name):
    try:
        return json.loads(bucket.blob(name).download_as_text())
    except NotFound:
        return {}


def cell(value):
    text = '; '.join(map(str, value)) if isinstance(value, list) else '' if value is None else str(value)
    return "'" + text if text.startswith(('=', '+', '-', '@', '\t', '\r')) else text  # job boards must not be able to run spreadsheet formulas


def rows(bucket, today=None):
    """Yield the CSV in pieces, one month in memory at a time. Jobs marked irrelevant are left out."""
    today = today or dt.date.today()
    oldest = (today - dt.timedelta(days=config.KEEP_ADS_DAYS)).isoformat()
    records, seen = read(bucket, inbox.FILE).get('records', {}), set()
    # The digest first: it holds the newest jobs even if archiving them failed. Saved and applied jobs stay however old they are.
    digest = read(bucket, 'digest.json')

    def sources():
        yield [dict(j, found=j.get('found') or (digest.get('at') or '')[:10]) for j in inbox.listed(digest)]
        for month in reversed(config.ads_months(today)):
            yield read(bucket, f'{config.ADS}{month}.json').values()
        yield [dict(r['job'], description=r.get('ad')) for r in records.values() if r['folder'] in ('saved', 'applied')]

    out = io.StringIO()
    out.write('\ufeff')  # Excel needs this to read umlauts
    writer = csv.writer(out)
    writer.writerow(COLUMNS)
    for jobs in sources():
        for job in jobs:
            key = inbox.job_id(job)
            folder = records.get(key, {}).get('folder', 'inbox')
            if key in seen or folder == 'passed' or (job.get('found') or oldest) < oldest:
                continue
            seen.add(key)
            ai = job.get('ai') or {}
            writer.writerow(map(cell, [key[:16], folder, *(job.get(k) for k in JOB), *(ai.get(k) for k in AI), job.get('description')]))
        yield out.getvalue()
        out.seek(0)
        out.truncate()
