"""Session/queue regression checks; no supplier network or credentials."""
import asyncio
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

SOURCE = Path(__file__).resolve().parents[2] / 'scraped_data/bestway/bestway_scraper.py'
spec = importlib.util.spec_from_file_location('bestway_under_test', SOURCE)
scraper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scraper)

class FakeCrawler:
    def __init__(self, **_kwargs): pass
    async def __aenter__(self): return self
    async def __aexit__(self, *_args): pass

class SessionTests(unittest.IsolatedAsyncioTestCase):
    async def exercise(self, *, checking=True, expired=False, refuse=False, saved_context=None):
        state = {'cookies': [{'name': 'unbxd_depot', 'domain': scraper.HOST, 'value': '810'}], 'origins': []}
        calls = []
        class FakeFetcher:
            def __init__(self, crawler, args, session): self.state = session
            async def get(self, url):
                calls.append(url)
                if refuse or (expired and len(calls) == 1): raise scraper.LoginRequired()
                return '<div id="shop-products"><span class="prodprice">£1.95</span></div>'
        args = SimpleNamespace(start_url=[scraper.BASE+'/product/788117-1'], state_file=Path('/fixture/session.json'),
            login=False, manual_login=False, show_browser=False, check_session=checking)
        report = {'pricing_context': saved_context}
        authenticate, collect = AsyncMock(return_value=state), AsyncMock()
        with patch.object(scraper, 'load_state', return_value=state), patch.object(scraper, 'Fetcher', FakeFetcher), \
             patch.object(scraper, 'authenticate', authenticate), patch.object(scraper, 'collect', collect), \
             patch.dict('sys.modules', {'crawl4ai': SimpleNamespace(AsyncWebCrawler=FakeCrawler, BrowserConfig=lambda **kw: kw)}):
            try:
                await scraper.run(args, report)
            except scraper.StopRun as error:
                return report, calls, authenticate, collect, error.code
        return report, calls, authenticate, collect, None

    async def test_check_verifies_listing_prices_without_collecting_products(self):
        report, calls, auth, collect, error = await self.exercise()
        self.assertEqual((report['status'], report['stop_reason']), ('ready', 'session_verified'))
        self.assertEqual(calls, [scraper.DEFAULT_START])
        auth.assert_not_awaited(); collect.assert_not_awaited(); self.assertIsNone(error)

    async def test_expired_session_refreshes_once_then_verifies(self):
        report, calls, auth, collect, error = await self.exercise(expired=True)
        self.assertEqual(auth.await_count, 1); self.assertEqual(len(calls), 2)
        self.assertEqual(report['status'], 'ready'); collect.assert_not_awaited()

    async def test_rejected_login_does_not_collect_or_repeat_credentials(self):
        _, _, auth, collect, error = await self.exercise(refuse=True)
        self.assertEqual(auth.await_count, 1); self.assertEqual(error, 'login_required')
        collect.assert_not_awaited()

    async def test_direct_product_runs_probe_on_listing_then_collect_requested_product(self):
        _, calls, _, collect, error = await self.exercise(checking=False)
        self.assertEqual(calls, [scraper.DEFAULT_START]); collect.assert_awaited_once(); self.assertIsNone(error)
        self.assertEqual(collect.await_args.args[1].start_url, [scraper.BASE+'/product/788117-1'])

    async def test_resume_does_not_mix_different_depot_prices(self):
        _, _, _, collect, error = await self.exercise(saved_context={'depot':'999','fulfilment':None})
        self.assertEqual(error, 'pricing_context_changed'); collect.assert_not_awaited()

    async def test_session_check_does_not_retry_slow_failed_fetches(self):
        fetch = object.__new__(scraper.Fetcher)
        fetch.args = SimpleNamespace(check_session=True, timeout=1)
        fetch._get_once = AsyncMock(side_effect=scraper.StopRun('offline', 'fetch_failed'))
        with self.assertRaises(scraper.StopRun): await fetch.get(scraper.DEFAULT_START)
        self.assertEqual(fetch._get_once.await_count, 1)

    async def test_check_session_cannot_resume_an_existing_collection(self):
        with patch('sys.argv', ['bestway_scraper.py', '--check-session', '--resume', '/fixture/checkpoint.json']):
            with self.assertRaises(SystemExit): scraper.arguments()

if __name__ == '__main__': unittest.main()
