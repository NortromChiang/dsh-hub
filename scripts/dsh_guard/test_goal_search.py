"""Machine-only Goal sessions must never supply a positive text, file or branch probe."""
import unittest
from search_fleet import visible_message


class MessageSourceTest(unittest.TestCase):
    def event(self, kind):
        return {'type':'user/message','data':{'role':'user','source':{'kind':kind},
            'content':[{'type':'text','text':'<goal_round> docs/plan.md branch develop'}]}}

    def test_machine_only_then_visible(self):
        events=[self.event(k) for k in ('goal','agent-instructions','runtime-context',
            'skill-catalog','time-context','model-selection','schedule','goal')]
        self.assertFalse(any(map(visible_message,events)))
        assistant={'role':'assistant','source':{'kind':'model'},'content':[{'type':'text','text':'OK'}]}
        self.assertIs(visible_message({'type':'assistant/message','data':{'message':assistant}}),assistant)

    def test_source_not_literal(self):
        for kind in ('user','retry',None):
            msg=self.event(kind)
            self.assertIs(visible_message(msg),msg['data'])
        form=self.event('user')
        form['data']['source']['form']=True
        self.assertIsNone(visible_message(form))

    def test_history_requires_visible_provenance(self):
        msg=self.event('user')
        for origin in ('goal','schedule','unknown','tool',None):
            self.assertIsNone(visible_message(msg,{'origin':origin}))
        self.assertIs(visible_message(msg,{'origin':'human'}),msg['data'])
