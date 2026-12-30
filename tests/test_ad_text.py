"""How a stored ad is split into headings, bullets and paragraphs."""
import unittest

from tests import paths  # noqa: F401
import ad_text


def shape(text):
    return [(b['kind'], b['text']) for b in ad_text.blocks(text)]


class AdTextTest(unittest.TestCase):
    def test_one_line_ad(self):
        self.assertEqual(shape('We build trading systems.   The role   You will own the platform behind them, day and night.   '
                               'Requirements   Strong Linux skills  Hands-on Kubernetes and  Docker  Python or Go'),
                         [('text', 'We build trading systems.'), ('heading', 'The role'),
                          ('text', 'You will own the platform behind them, day and night.'), ('heading', 'Requirements'),
                          ('bullet', 'Strong Linux skills'), ('bullet', 'Hands-on Kubernetes and Docker'), ('bullet', 'Python or Go')])

    def test_close_sentences_are_a_list(self):
        self.assertEqual([k for k, _ in shape('What you do   Build it well.  Run it at night.  Fix it when it breaks.   We are a team of ten people who care.')],
                         ['heading', 'bullet', 'bullet', 'bullet', 'text'])

    def test_ad_with_lines(self):
        self.assertEqual(shape('About us\n\nWe are a small team that runs a very large platform for others.\n\nYour tasks:\n- Run it\n-\n  Fix it\n* Improve it'),
                         [('heading', 'About us'), ('text', 'We are a small team that runs a very large platform for others.'),
                          ('heading', 'Your tasks'), ('bullet', 'Run it'), ('bullet', 'Fix it'), ('bullet', 'Improve it')])

    def test_html_ad(self):
        self.assertEqual(shape('<h2>Benefits</h2><ul><li>Pay &amp; pension</li><li>Time off</li></ul><script>x</script>'),
                         [('heading', 'Benefits'), ('bullet', 'Pay & pension'), ('bullet', 'Time off'), ('text', 'x')])

    def test_nothing(self):
        self.assertEqual(shape(''), [])
        self.assertEqual(shape(None), [])


if __name__ == '__main__':
    unittest.main()
