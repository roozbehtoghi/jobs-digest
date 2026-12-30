"""Turns a stored job ad into headings, bullets and paragraphs, so it reads like the original.

Boards send ads in different shapes: with line breaks, as HTML, or (LinkedIn) as one line where only runs of spaces show where a
heading, a bullet or a paragraph used to start. Words are never changed, added or left out.
"""
import html
import re

BREAK = re.compile(r'<\s*(?:br|/p|/div|/h[1-6]|/ul|/ol|/li|p|div|h[1-6]|ul|ol)\b[^>]*>', re.I)
BULLET = re.compile(r'(?:[-–—*•·▪●◦‣✓✔➤►]|\d{1,2}[.)])\s+')
# A line that stops on one of these goes on: the board put extra spaces around a bold or linked word.
OPEN = re.compile(r"(?:\b(?:a|an|the|to|of|for|with|and|or|our|your|as|in|at|by|on|from|is|are|be|we|you|this|that|via|per|der|die|das|und|für|mit|bei|als)|[,&/(–-])$", re.I)
END = ('.', '!', '?', ';', ',', '…')


def pieces(text):
    """[(text, gap before it)]: gap 3 is a clear break (new line or 3+ spaces), 2 a weak one."""
    out = []
    for line in text.split('\n'):
        gap = 3
        for part in re.split(r'(\s{2,})', line):
            if not part.strip():
                if part:
                    gap = max(gap, 3 if len(part) > 2 else 2)
                continue
            part = part.strip()
            if out and (gap < 3 or '\n' not in text) and not BULLET.match(part) and (re.match(r'[a-zäöü,.;:)&/]', part) or OPEN.search(out[-1][0])):
                space = '' if re.match(r'[,.;:)]', part) else ' '
                out[-1] = (out[-1][0] + space + part, out[-1][1])
            else:
                out.append((part, gap))
            gap = 2
    return out


def blocks(text):
    """[{'kind': 'heading' | 'bullet' | 'text', 'text': ...}]"""
    text = (text or '').replace('\r\n', '\n').replace('\xa0', ' ').replace('\u200b', '')
    if re.search(r'<\s*/?\s*(?:p|br|li|ul|div|strong|b|h[1-6])\b', text, re.I) or re.search(r'&(?:amp|nbsp|lt|gt|quot|#\d+);', text):
        text = html.unescape(re.sub(r'<\s*li\b[^>]*>', '\n- ', text, flags=re.I))
        text = re.sub(r'<\s*li\b[^>]*>', '\n- ', text, flags=re.I)  # some boards escape the tags too
        text = re.sub(r'</?[a-z][^>]{0,300}>', '', BREAK.sub('\n', text), flags=re.I).replace('\xa0', ' ')
    text = text.replace('**', '')
    text = re.sub(r'(?m)^[ \t]*([-–*•·▪●◦])[ \t]*\n\s*', r'\1 ', text)  # a bullet left alone on its line belongs to the next one
    one_line = text.strip().count('\n') < 4
    parts, out, gaps = pieces(text), [], []
    for i, (part, gap) in enumerate(parts):
        after = parts[i + 1] if i + 1 < len(parts) else None
        marked = BULLET.match(part)
        title = re.match(r'#{1,6}\s+(.+)', part)
        short = len(part) <= 70 and len(part.split()) <= 9 and not part.endswith(END)
        if title:
            kind, part = 'heading', title[1]
        elif marked and (not part[0].isdigit() or len(part) > 12):
            kind, part = 'bullet', part[marked.end():]
        elif short and after and (part.endswith(':') or part.isupper() and len(part) > 3 or gap > 2 and (after[1] > 2)
                                  and (one_line or BULLET.match(after[0]) or len(after[0]) > len(part) + 25)):
            kind = 'heading'
        elif one_line and len(part) < 260 and not part.endswith(('.', '!', '?', ':')) and (gap == 2 or after and after[1] == 2):
            kind = 'bullet'
        else:
            kind = 'text'
        if re.search(r'\w', part):  # not a line of dashes
            gaps.append(gap)
            out.append({'kind': kind, 'text': part.strip().rstrip(':') if kind == 'heading' else part.strip()})
    return even_lists(out, gaps) if one_line else out


def even_lists(items, gaps):
    """In a one-line ad, three or more short sentences set close together are a list, and so are up to three between two bullets."""
    run = []
    for i in range(len(items) + 1):
        short = i < len(items) and items[i]['kind'] == 'text' and len(items[i]['text']) < 220
        if short and (not run or gaps[i] == 2):
            run.append(i)
            continue
        if len(run) > 2:
            for k in run:
                items[k]['kind'] = 'bullet'
        run = [i] if short else []
    marks = [i for i, item in enumerate(items) if item['kind'] == 'bullet']
    for a, b in zip(marks, marks[1:]):
        between = items[a + 1:b]
        if len(between) <= 3 and all(item['kind'] == 'text' and len(item['text']) < 320 for item in between):
            for item in between:
                item['kind'] = 'bullet'
    return items
