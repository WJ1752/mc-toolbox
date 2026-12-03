import json
import sys
import tempfile
import unittest
from pathlib import Path
from threading import Event
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'vendor' / 'mc-i18n'))

from mc_i18n.config import AppConfig
from mc_i18n.core.engines.demo import DemoEngine
from mc_i18n.core.pipeline import PipelineOptions, TranslationPipeline


class FailedEngine(DemoEngine):
    name = 'offline-test'

    def translate_batch_with_retry(self, texts):
        raise RuntimeError('engine unavailable')


class TranslationFlowTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='mtb-translation-test-')
        self.addCleanup(temp.cleanup)
        self.pack = Path(temp.name)
        language = self.pack / 'assets' / 'fixture' / 'lang' / 'en_us.json'
        language.parent.mkdir(parents=True)
        language.write_text(json.dumps({'test.line': 'Original text'}), encoding='utf-8')

    def test_cancel_at_scan_start_does_not_call_the_engine(self):
        cancelled = Event()
        with patch('mc_i18n.core.pipeline.create_engine') as create_engine:
            result = TranslationPipeline(AppConfig()).run(self.pack, PipelineOptions(
                cancel_check=cancelled.is_set,
                progress_cb=lambda stage, *_: cancelled.set() if stage == 'scan' else None,
            ))
        self.assertTrue(result.cancelled)
        create_engine.assert_not_called()
        self.assertIsNone(result.output_dir)

    def test_formal_translation_failure_does_not_emit_demo_text(self):
        names = []

        def engine(name, app):
            names.append(name)
            return DemoEngine(app) if name == 'demo' else FailedEngine(app)

        with patch('mc_i18n.core.pipeline.create_engine', side_effect=engine):
            result = TranslationPipeline(AppConfig()).run(self.pack, PipelineOptions(
                engine_primary='offline-test', engine_fallback=['demo'], no_cache=True,
            ))

        self.assertEqual(names, ['offline-test'])
        self.assertEqual(result.entries_failed, 1)
        self.assertEqual(result.failures[0]['source'], 'Original text')
        self.assertEqual(list(result.output_dir.rglob('zh_cn.json')), [])
        source = self.pack / 'assets' / 'fixture' / 'lang' / 'en_us.json'
        self.assertEqual(json.loads(source.read_text(encoding='utf-8')), {'test.line': 'Original text'})


if __name__ == '__main__':
    unittest.main()
