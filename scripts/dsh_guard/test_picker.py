"""Ensure a default-only list or a cached preview cannot pass as live availability."""
import unittest

from picker import summarize


class PickerChecks(unittest.TestCase):
    def test_model_and_effort_have_actual_choices(self):
        for adapter, model, count in [('codex', 'gpt-6.1-terra', 6), ('antigravity', 'gemini-4-hydrogen', 4)]:
            levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'][:count]
            placeholder = dict(id='provider-default', efforts=[])
            target = dict(id=model, efforts=levels)
            second = dict(id='another', efforts=[])
            value = dict(groups=[dict(models=[placeholder, target, second])])
            self.assertEqual(summarize(adapter, value), dict(modelId=model, effortId='low', models=2, levels=count))
            for state in [dict(fallback=True), dict(nativeRefreshPending=True), dict(nativeCatalogState='cached')]:
                with self.assertRaises(ValueError):
                    summarize(adapter, dict(value, **state))
            for models in [[placeholder], [placeholder, target], [target, target],
                           [dict(target, efforts=['low']), second], [dict(target, efforts=[]), second]]:
                with self.assertRaises(ValueError):
                    summarize(adapter, dict(groups=[dict(models=models)]))
