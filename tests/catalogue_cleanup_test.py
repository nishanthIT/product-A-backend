import copy
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
from prepareCatalogueCleanup import build_plan, display_size, gtin, normalized_title, resolve, size_key

UNIT = '5449000000996'
CASE = '5010511040445'


def record(**overrides):
    return dict({'barcode': UNIT, 'name': 'Coca-Cola Original Taste 330ml', 'size': '330ml',
                 'unitsPerCase': 24, 'caseBarcode': None, 'reference': {'source': 'test'}, 'priority': 1, 'issues': []}, **overrides)


def state(products=None, refs=None, packaging=None):
    return {'products': products or [], 'packaging': packaging or [], 'refsByProduct': refs or {}}


class CleanupTests(unittest.TestCase):
    def test_gtin_preserves_identifiers_and_rejects_bad_checksums(self):
        self.assertEqual(gtin(UNIT), gtin('0' + UNIT))
        for code in ['0', '123', '5449000000997', UNIT + UNIT, 'https://qr', 'FM137646']:
            self.assertIsNone(gtin(code))

    def test_unit_conversion_and_nested_pack_are_separate(self):
        self.assertEqual(size_key('70cl'), '700ml')
        self.assertEqual(size_key('6 × 4*330ML'), '6x4x330ml')
        self.assertEqual(display_size(size_key('4x1.25L')), '4 × 1.25 L')
        self.assertEqual(size_key('2 rolls'), '2roll')
        for bad in ['0ml', '1.5x330ml', 'case', '1', 'null', '6x12']:
            self.assertIsNone(size_key(bad))

    def test_names_keep_size_aliases_prices_and_are_idempotent(self):
        title = normalized_title('COKE ORIGINAL 330ML PM1.15', '330ml')
        self.assertEqual(title, 'Coca-Cola (Coke) Original PMP £1.15 — 330 ml')
        self.assertEqual(normalized_title(title, '330ml'), title)
        self.assertEqual(normalized_title('DIET COKE 8 PACK PM 4.50', '8x330ml'), 'Diet Coke PMP £4.50 — 8 × 330 ml')
        self.assertNotIn('Â', normalized_title('COKE PMÂ£1.00 500ML', '500ml'))

    def test_conflicting_supplier_sizes_are_held(self):
        self.assertIn('conflicting_supplier_sizes', resolve(['Coke'], [record(), record(size='500ml', name='Coke 500ml')])[2])
        self.assertIn('existing_retail_size_conflict', resolve(['Coke'], [record()], '500ml')[2])

    def test_flavour_conflicts_and_unknown_sizes_are_held(self):
        self.assertIn('conflicting_cola_variant', resolve(['COKE CHERRY FLOAT'], [record(name='Coca-Cola Vanilla 330ml')])[2])
        self.assertIn('missing_verified_retail_size', resolve(['COKE'], [])[2])
        self.assertIn('multipack_missing_individual_volume', resolve(['COKE 8PK'], [])[2])

    def test_verified_retail_multipack_is_not_collapsed(self):
        r = record(name='DIET COKE 8 PACK PM 4.50', size='8x330ml', unitsPerCase=3)
        name, size, reasons, _ = resolve(['Diet Coke 8 Pack'], [r])
        self.assertEqual(reasons, [])
        self.assertEqual(size, '8x330ml')
        self.assertIn('unverified_retail_versus_outer_pack', resolve(['COKE 10*330ML'], [])[2])

    def test_live_unit_case_and_legacy_zero_matches_do_not_import(self):
        csv = [{'ID': '1', 'Barcode': UNIT, 'Description': 'Coke 330ml'}]
        for p in [{'id': 'a', 'barcode': '0' + UNIT, 'title': 'Coke 330ml'},
                  {'id': 'a', 'barcode': '5000112688313', 'caseBarcode': UNIT, 'title': 'Diet Coke'}]:
            self.assertEqual(build_plan(state([p]), csv, {})['creates'], [])
        p = {'id': 'a', 'barcode': '42124276', 'title': 'Gum'}
        rows = [{'ID': '1', 'Barcode': '0000042124276', 'Description': 'Gum'}]
        self.assertFalse(build_plan(state([p]), rows, {})['creates'])

    def test_duplicate_source_variants_collapse_and_rerun_is_noop(self):
        rows = [{'ID': '1', 'Barcode': UNIT, 'Description': 'Coke 330ml'},
                {'ID': '2', 'Barcode': '0' + UNIT, 'Description': 'Coca Cola 330ml'}]
        sources = {gtin(UNIT): [record()]}
        first = build_plan(state(), rows, sources)
        self.assertEqual(len(first['creates']), 1)
        self.assertEqual(len(first['packageCreates']), 1)
        self.assertEqual(first['packageCreates'][0]['unitsPerCase'], 24)
        self.assertEqual(first['packageCreates'][0]['packageSizeKey'], '330ml')
        second = build_plan(state([first['creates'][0]['product']], packaging=first['packageCreates']), rows, sources)
        self.assertFalse(second['creates'])
        self.assertFalse(second['updates'])
        self.assertFalse(second['deletes'])

    def test_only_unreferenced_invalid_test_fixtures_are_deleted(self):
        products = [
            {'id': 'test', 'barcode': '123', 'title': 'TEST99'},
            {'id': 'used', 'barcode': '123456', 'title': 'TEST100'},
            {'id': 'stock', 'barcode': '1234567', 'title': 'TEST101', 'stockQuantity': 5},
            {'id': 'internal', 'barcode': '1', 'title': 'Carrier bags'},
            {'id': 'valid', 'barcode': UNIT, 'title': 'TEST102'},
        ]
        plan = build_plan(state(products, {'used': {'ProductAtShop': 1}}), [], {})
        self.assertEqual([r['before']['id'] for r in plan['deletes']], ['test'])

    def test_existing_identity_collisions_and_reviewed_size_are_protected(self):
        p = {'id': 'one', 'barcode': UNIT, 'title': 'Coke', 'packetSize': None}
        other = {**p, 'id': 'two', 'barcode': '0' + UNIT}
        self.assertFalse(build_plan(state([p, other]), [], {gtin(UNIT): [record()]})['updates'])
        known = [{'id': 'case', 'productId': 'one', 'caseGtin': None, 'packageSize': '500ml'}]
        self.assertFalse(build_plan(state([p], packaging=known), [], {gtin(UNIT): [record()]})['updates'])

    def test_conflicting_case_ownership_is_never_created(self):
        p = {'id': 'owner', 'barcode': CASE, 'title': 'Other 120g'}
        rows = [{'ID': '1', 'Barcode': UNIT, 'Description': 'Coke 330ml'}]
        plan = build_plan(state([p]), rows, {gtin(UNIT): [record(caseBarcode=CASE)]})
        self.assertEqual(len(plan['creates']), 1)
        self.assertEqual(plan['packageCreates'], [])

    def test_no_price_inventory_or_barcode_rewrite(self):
        p = {'id': 'one', 'barcode': UNIT, 'title': 'Coke', 'packetSize': None, 'rrp': '1.2', 'stockQuantity': 20}
        original = copy.deepcopy(p)
        plan = build_plan(state([p]), [], {gtin(UNIT): [record()]})
        self.assertEqual(p, original)
        self.assertEqual(set(plan['updates'][0]['changes']), {'title', 'packetSize'})


if __name__ == '__main__':
    unittest.main()
