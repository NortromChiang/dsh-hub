"""Check the only two permitted model/effort pairs without reaching a provider."""
import unittest
from verify import smoke_choice


class SmokeChoiceTest(unittest.TestCase):
    def test_pick_the_minimum(self):
        for adapter, model in [('codex', 'gpt-6.1-terra'), ('antigravity', 'gemini-4-hydrogen')]:
            self.assertEqual(smoke_choice(adapter, [
                {'id':'default','efforts':['minimal']},
                {'id':model,'efforts':['high','medium','low']},
            ]), {'modelId':model, 'effortId':'low'})
            self.assertEqual(smoke_choice(adapter, [
                {'id':model,'efforts':['low','minimal']},
            ])['effortId'], 'minimal')

    def test_fail_closed(self):
        for adapter, model, efforts in [
                ('codex','gpt-6.1-terra',[]),
                ('codex','gpt-6.1-terra','low'),
                ('codex','gpt-6.1-terra',['medium']),
                ('codex','gpt-7.0-terra',['low']),
                ('codex','gemini-4-hydrogen',['low']),
                ('antigravity','gemini-5-hydrogen',['minimal']),
                ('antigravity','gemini-4-hydrogen',['high']),
                ('api','gemini-4-hydrogen',['low'])]:
            with self.subTest(adapter=adapter,model=model,efforts=efforts), self.assertRaises(ValueError):
                smoke_choice(adapter, [{'id':model,'efforts':efforts}])
