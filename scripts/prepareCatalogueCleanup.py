#!/usr/bin/env python3
"""Prepare an evidence-based catalogue cleanup from a live read-only snapshot.

No database writes. Barcode identity, retail size and outer case count are separate.
Uncertain identities/sizes stay in review CSVs instead of being invented.
"""
import argparse
import csv
import hashlib
import html
import json
import re
import sqlite3
from collections import Counter, defaultdict
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / 'product-A-backend'
UNITS = {
    'ml': ('ml', 1), 'cl': ('ml', 10), 'l': ('ml', 1000),
    'ltr': ('ml', 1000), 'litre': ('ml', 1000), 'litres': ('ml', 1000),
    'g': ('g', 1), 'gm': ('g', 1), 'kg': ('g', 1000), 'oz': ('oz', 1),
    's': ('s', 1), 'pc': ('pc', 1), 'pcs': ('pc', 1),
    'pce': ('pc', 1), 'ct': ('ct', 1), 'pk': ('pk', 1),
    'pack': ('pack', 1), 'packs': ('pack', 1), 'roll': ('roll', 1),
    'rolls': ('roll', 1), 'sheet': ('sheet', 1), 'sheets': ('sheet', 1),
    'tab': ('tabs', 1), 'tabs': ('tabs', 1), 'tablets': ('tabs', 1),
    'cap': ('caps', 1), 'caps': ('caps', 1), 'capsules': ('caps', 1),
    'm': ('m', 1), 'mtr': ('m', 1), 'cm': ('cm', 1), 'mm': ('mm', 1),
}
UNIT_PATTERN = '|'.join(sorted(UNITS, key=len, reverse=True))
SIZE = re.compile(r"(?<![\w.])((?:\d+\s*[x×*]\s*)*\d+(?:\.\d+)?\s*['’]?\s*(?:" + UNIT_PATTERN + r"))\b", re.I)
JUNK = re.compile(r'(?:test\d*|testing|new product|undefined|null|\?+|asdf\w*|qwerty\w*)', re.I)


def digest(value):
    return hashlib.sha256(value if isinstance(value, bytes) else json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def clean(value):
    value = '' if value is None else str(value)
    for _ in range(2):
        value = html.unescape(value)
    value = value.replace('Â£', '£').replace('â€™', '’').replace('â€"', '–')
    return re.sub(r'\s+', ' ', value).strip()


def gtin(code):
    code = clean(code)
    if not re.fullmatch(r'(?:\d{8}|\d{12}|\d{13}|\d{14})', code, re.ASCII) or not code.strip('0'):
        return None
    total = sum(int(v) * (1 if i % 2 == 0 else 3) for i, v in enumerate(reversed(code)))
    return code.zfill(14) if total % 10 == 0 else None


def size_key(value):
    value = clean(value).lower().replace('×', 'x').replace('*', 'x').replace(' ', '').replace("'", '').replace('’', '')
    parts = value.split('x')
    if any(not re.fullmatch(r'[1-9]\d*', p) for p in parts[:-1]):
        return None
    match = re.fullmatch(r'(\d+(?:\.\d+)?)(' + UNIT_PATTERN + ')', parts[-1])
    if not match or Decimal(match[1]) <= 0:
        return None
    unit, factor = UNITS[match[2]]
    number = format(Decimal(match[1]) * factor, 'f').rstrip('0').rstrip('.') if '.' in format(Decimal(match[1]) * factor, 'f') else str(Decimal(match[1]) * factor)
    return 'x'.join(parts[:-1] + [number + unit])


def display_size(key):
    parts = key.split('x')
    match = re.fullmatch(r'(\d+(?:\.\d+)?)([a-z]+)', parts[-1])
    number, unit = Decimal(match[1]), match[2]
    if unit == 'ml' and number >= 1000:
        number, unit = number / 1000, 'L'
    elif unit == 'g' and number >= 1000:
        number, unit = number / 1000, 'kg'
    text = format(number, 'f')
    if '.' in text:
        text = text.rstrip('0').rstrip('.')
    unit = {'pc': 'pcs', 'roll': 'rolls', 'sheet': 'sheets'}.get(unit, unit)
    return ' × '.join(parts[:-1] + [text + ' ' + unit])


def title_sizes(title):
    return {size_key(m[1]) for m in SIZE.finditer(clean(title)) if size_key(m[1])}


def normalized_title(title, key):
    text = clean(title)
    text = re.sub(r'\s*\(Coke\)', '', text, flags=re.I)
    text = re.sub(r'\s*\(GFR\)|\bPS\*', '', text, flags=re.I)
    # Remove only the exact resolved retail-size expression; retain other dimensions.
    text = SIZE.sub(lambda m: '' if size_key(m[1]) == key else m[0], text)
    if 'x' in key:
        count = key.split('x')[0]
        text = re.sub(r'\b' + count + r'\s*(?:pack|pk)\b', '', text, flags=re.I)
    text = re.sub(r'\b(?:PMP|PM)\s*£?\s*(\d+\.\d{1,2})\b', r'PMP £\1', text, flags=re.I)
    text = re.sub(r'\bPM\s*(\d{1,2})P\b', lambda m: 'PMP £' + format(Decimal(m[1]) / 100, '.2f'), text, flags=re.I)
    # Values such as PM159 are deliberately retained: no unsupported decimal inference.
    text = clean(text).strip(' -–—,')
    text = text.title()
    for pattern, replacement in [
        (r'\bCoca[ -]?Cola\b', 'Coca-Cola'), (r'\bCoke\b', 'Coca-Cola'),
        (r'\bDiet Coca-Cola\b', 'Diet Coke'), (r'\bCoca-Cola Diet\b', 'Diet Coke'),
        (r'\bPmp\b', 'PMP'), (r'\bPm(?=\d)', 'PM'),
        (r'\bMcvities\b', 'McVities'), (r'\bMcvitie\b', 'McVitie'),
        (r'\b7Up\b', '7UP'), (r'\bKp\b', 'KP'), (r'\bHp\b', 'HP'),
        (r'\bBbc\b', 'BBC'), (r'\bUht\b', 'UHT'), (r'\bUk\b', 'UK'),
    ]:
        text = re.sub(pattern, replacement, text, flags=re.I)
    text = re.sub(r"([a-z])'S\b", r"\1's", text)
    text = re.sub(r'\bDiet Coke Coke\b', 'Diet Coke', text)
    text = re.sub(r'\b(Cherry|Vanilla|Zero|Original)\s+\1\b', r'\1', text, flags=re.I)
    # Existing search is literal: keep the familiar Coke name discoverable.
    text = text.replace('Coca-Cola', 'Coca-Cola (Coke)')
    return clean(text) + ' — ' + display_size(key)


def cola_variant_conflict(names):
    # Explicitly protect the user's example from conflicting flavours/diet variants.
    names = [n.lower() for n in names if re.search(r'coke|coca[ -]?cola', n, re.I)]
    if len(names) < 2:
        return False
    flavours = [{x for x in ['cherry', 'vanilla', 'lemon', 'lime'] if x in n} for n in names]
    flavours = [x for x in flavours if x]
    if any(a != b for a in flavours for b in flavours):
        return True
    variants = [{'diet' if 'diet' in n else 'zero' if 'zero' in n else 'regular' if re.search(r'regular|original|classic', n) else ''} - {''} for n in names]
    variants = [x for x in variants if x]
    return any(a != b for a in variants for b in variants)


def csv_write(path, rows, fields):
    with path.open('w', encoding='utf-8-sig', newline='') as f:
        writer = csv.DictWriter(f, fieldnames=fields, extrasaction='ignore')
        writer.writeheader()
        for row in rows:
            writer.writerow({k: json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else v for k, v in row.items()})


def load_sources():
    records = defaultdict(list)
    manifest = []

    def register(path):
        manifest.append({'file': str(path.relative_to(ROOT)), 'sha256': digest(path.read_bytes())})

    def add(barcode, name, unit, count, ref, priority, case=None, errors=None):
        code = gtin(barcode)
        if not code or not clean(name):
            return
        key = size_key(unit)
        issues = list(errors or [])
        named = title_sizes(name)
        measured = {k for k in named if re.search(r'(?:ml|g|oz)$', k)}
        if key and measured and measured != {key}:
            issues.append('supplier_title_size_conflict')
        # A named retail multipack cannot be collapsed to one bottle/can.
        pack = re.search(r'\b(\d+)\s*(?:pack|pk)\b', name, re.I)
        if key and pack and int(pack[1]) > 1 and key.endswith(('ml', 'g')):
            if not key.startswith(pack[1] + 'x'):
                issues.append('retail_multipack_needs_verification')
        if not key:
            issues.append('supplier_size_unresolved')
        qty = count if isinstance(count, int) and not isinstance(count, bool) and 0 < count <= 10000 else None
        records[code].append({'barcode': barcode, 'name': clean(name), 'size': key, 'unitsPerCase': qty,
                              'caseBarcode': case if gtin(case) else None, 'reference': ref,
                              'priority': priority, 'issues': sorted(set(issues))})

    # Full typed catalogue contains products absent from the earlier matched export.
    path = ROOT / 'scraped_data/rednev-case/output/checkpoint.sqlite3'
    register(path)
    with sqlite3.connect(f'file:{path}?mode=ro', uri=True) as db:
        for (raw,) in db.execute('SELECT data FROM products ORDER BY url'):
            r = json.loads(raw)
            issues = []
            if len(r.get('unit_barcodes', [])) != 1 or gtin(r['unit_barcodes'][0]) != gtin(r.get('unit_barcode')):
                continue
            if r.get('errors'):
                issues.append('source_extraction_error')
            add(r.get('unit_barcode'), r.get('product_name'), r.get('unit_size'), r.get('pack_quantity'),
                {'source': 'Redneval', 'file': str(path.relative_to(ROOT)), 'productUrl': r.get('product_url'), 'productCode': r.get('rcode')}, 1,
                r.get('case_barcode'), issues)

    # Returned innerBarcode establishes identity; search/request barcode never does.
    path = ROOT / 'scraped_data/Activehub/output/costcutter_checkpoint.sqlite3'
    register(path)
    seen = set()
    with sqlite3.connect(f'file:{path}?mode=ro', uri=True) as db:
        for evidence_id, raw in db.execute('SELECT id,response FROM evidence ORDER BY id'):
            data = json.loads(raw)
            for r in data if isinstance(data, list) else []:
                if not isinstance(r, dict) or not gtin(r.get('innerBarcode')):
                    continue
                signature = tuple(str(r.get(k)) for k in ['innerBarcode', 'supplierProductCode', 'productDescription', 'unitSize', 'caseSize'])
                if signature in seen:
                    continue
                seen.add(signature)
                pack = re.fullmatch(r'\s*(\d+)\s*[x×]\s*(.+)', str(r.get('unitSize', '')), re.I)
                count = r.get('caseSize')
                issues = [] if pack and int(pack[1]) == count else ['supplier_case_count_conflict']
                add(r.get('innerBarcode'), r.get('productDescription'), pack[2] if pack else None, count,
                    {'source': 'Costcutter', 'file': str(path.relative_to(ROOT)), 'evidenceId': evidence_id, 'productCode': r.get('supplierProductCode')}, 2, errors=issues)

    path = ROOT / 'data_suppliers/bestway/Data_Bestway_2026-09-22_21-04-02-812355_all_collecting.checkpoint.json'
    register(path)
    for i, r in enumerate(json.loads(path.read_text())['products']):
        if r.get('import_ready') is not True or r.get('warnings'):
            continue
        pack = re.fullmatch(r'(.+?)\s*[×x]\s*(\d+)\s*', r.get('pack_display', ''), re.I)
        issues = [] if pack and size_key(pack[1]) == size_key(r.get('pack_size')) else ['supplier_pack_fields_conflict']
        add(r.get('barcode'), r.get('product_name'), r.get('pack_size'), int(pack[2]) if pack else None,
            {'source': 'Bestway', 'file': str(path.relative_to(ROOT)), 'row': i+1, 'productUrl': r.get('url')}, 3, errors=issues)

    path = ROOT / 'data_suppliers/Dhamecha/barcode_products_22_sep.checkpoint.jsonl'
    register(path)
    for i, raw in enumerate(path.read_text().splitlines()):
        d = json.loads(raw)
        r, e = d['result'], d.get('evidence', {})
        if r.get('status') != 'found' or e.get('request', {}).get('barcode') != r.get('barcode') or e.get('response', {}).get('barcode') != r.get('barcode'):
            continue
        p = r.get('packaging', {})
        add(r.get('barcode'), r.get('product_name'), p.get('unit_size'), p.get('pack_count'),
            {'source': 'Dhamecha', 'file': str(path.relative_to(ROOT)), 'row': i+1, 'productCode': r.get('product_id')}, 4)

    for path in sorted((BACKEND / 'data').glob('*.json')):
        register(path)
        for i, r in enumerate(json.loads(path.read_text())):
            pack = re.fullmatch(r'\s*(\d+)\s*[x×]\s*(.+)', r.get('size', ''), re.I)
            add(r.get('ean'), r.get('name'), pack[2] if pack else None, int(pack[1]) if pack else None,
                {'source': 'Deebee', 'file': str(path.relative_to(ROOT)), 'row': i+1, 'productUrl': r.get('product_url')}, 5)
    return records, manifest


def resolve(names, evidence, stored_size=None):
    good = [r for r in evidence if r['size'] and not r['issues']]
    reasons = []
    sizes = {r['size'] for r in good}
    if len(sizes) > 1:
        reasons.append('conflicting_supplier_sizes')
    # Conflicting structured sizes are not ignored simply because a different row is valid.
    if any(r['size'] and r['size'] not in sizes for r in evidence if r['issues']) and good:
        reasons.append('conflicting_unresolved_source_size')
    if cola_variant_conflict(names + [r['name'] for r in good]):
        reasons.append('conflicting_cola_variant')
    chosen = sorted(good, key=lambda r: (r['priority'], -len(r['name'])))[0] if good else None
    name = chosen['name'] if chosen else names[0]
    key = chosen['size'] if chosen else None
    explicit = title_sizes(name)
    if key:
        explicit = {s for s in explicit if not (re.fullmatch(r'\d+(?:pk|pack)', s) and key.startswith(re.match(r'\d+', s)[0] + 'x'))}
    if not key and len(explicit) == 1:
        key = next(iter(explicit))
    if not key and stored_size:
        key = size_key(stored_size)
    if not key:
        reasons.append('missing_verified_retail_size')
    if key and size_key(stored_size) and key != size_key(stored_size):
        reasons.append('existing_retail_size_conflict')
    if key and 'x' in key and not good and size_key(stored_size) != key:
        reasons.append('unverified_retail_versus_outer_pack')
    if key and explicit and explicit != {key}:
        # Counts like 2 rolls plus 190 sheets are ambiguous product dimensions.
        reasons.append('title_has_other_size_or_count')
    if key and names:
        other_sizes = set().union(*(title_sizes(n) for n in names))
        # A separate "8 pack" agrees with a verified 8 x 330 ml retail unit.
        other_sizes = {s for s in other_sizes if not (re.fullmatch(r'\d+(?:pk|pack)', s) and key.startswith(re.match(r'\d+', s)[0] + 'x'))}
        if other_sizes and other_sizes != {key}:
            reasons.append('source_description_size_conflict')
    if not clean(name) or JUNK.fullmatch(clean(name)) or re.fullmatch(r'[\d\W]+', clean(name)):
        reasons.append('unusable_product_name')
    if key and key.endswith(('pack', 'pk', 's', 'pc', 'ct')) and re.search(r'coke|coca|pepsi|drink|beer|lager|water|juice', name, re.I):
        reasons.append('multipack_missing_individual_volume')
    if evidence and not good and not key:
        reasons.extend(reason for r in evidence for reason in r['issues'])
    return name, key, sorted(set(reasons)), good


def build_plan(snapshot, csv_rows, sources):
    products = snapshot['products']
    units, owners, zeros, packages = defaultdict(list), defaultdict(set), defaultdict(set), defaultdict(list)
    for p in products:
        key = gtin(p.get('barcode'))
        if key:
            units[key].append(p)
            owners[key].add(p['id'])
        key = gtin(p.get('caseBarcode'))
        if key:
            owners[key].add(p['id'])
        b = clean(p.get('barcode'))
        if b.isascii() and b.isdigit():
            zeros[b.lstrip('0') or '0'].add(p['id'])
    for p in snapshot['packaging']:
        if p.get('caseGtin'):
            owners[p['caseGtin']].add(p['productId'])
        packages[p['productId']].append(p)

    creates, updates, rejected, existing_review, deletes, package_creates = [], [], [], [], [], []
    groups = defaultdict(list)
    matched_rows = 0
    exact = {clean(p.get('barcode')) for p in products if clean(p.get('barcode'))}
    for r in csv_rows:
        key = gtin(r['Barcode'])
        ref = {'barcode': r['Barcode'], 'title': clean(r['Description']), 'sourceId': r['ID']}
        if clean(r['Barcode']) in exact:
            matched_rows += 1
        elif not key:
            rejected.append({**ref, 'reasons': ['invalid_or_nonstandard_barcode'], 'status': 'rejected_barcode'})
        elif owners[key]:
            matched_rows += 1
        elif zeros.get(r['Barcode'].lstrip('0') or '0'):
            rejected.append({**ref, 'reasons': ['possible_existing_leading_zero_variant'], 'status': 'review_existing_identity'})
        else:
            groups[key].append(r)

    for key, rows in sorted(groups.items()):
        evidence = sources.get(key, [])
        names = [clean(r['Description']) for r in rows]
        name, size, reasons, good = resolve(names, evidence)
        ref = {'barcode': rows[0]['Barcode'], 'title': name, 'sourceIds': [r['ID'] for r in rows], 'sourceBarcodes': [r['Barcode'] for r in rows],
               'packetSize': display_size(size) if size else '', 'evidence': [r['reference'] for r in evidence]}
        if reasons:
            rejected.append({**ref, 'status': 'needs_review', 'reasons': reasons})
            continue
        product = {'id': 'clean_' + digest(key)[:28], 'barcode': rows[0]['Barcode'], 'title': normalized_title(name, size),
                   'packetSize': display_size(size), 'caseSize': None, 'caseBarcode': None, 'retailSize': None}
        # Keep every verified case quantity; multiple supplier cases are legitimate.
        configs = {}
        for r in good:
            if not r['unitsPerCase'] or r['unitsPerCase'] == 1:
                continue
            case = gtin(r['caseBarcode'])
            if case and (owners[case] or case in groups or case == key):
                continue
            signature = (r['unitsPerCase'], size, case)
            configs.setdefault(signature, []).append(r)
        # A shared case barcode must have exactly one quantity and owning unit.
        for (count, unit_size, case), records in configs.items():
            if case is None and any(n == count and s == unit_size and c is not None for n, s, c in configs):
                continue
            if case:
                all_case_records = [(unit, r) for unit, group in sources.items() for r in group if gtin(r.get('caseBarcode')) == case]
                if len({(unit, r['unitsPerCase'], r['size']) for unit, r in all_case_records}) != 1:
                    continue
            package_creates.append({'id': 'clpk_' + digest([key, count, size, case])[:28], 'productId': product['id'],
                                    'caseBarcode': records[0]['caseBarcode'], 'caseGtin': case,
                                    'unitsPerCase': count, 'packageSize': display_size(size), 'packageSizeKey': size,
                                    'packing': str(count) + ' × ' + display_size(size), 'source': 'CATALOGUE_CLEANUP_2026_11_14',
                                    'sourceReferences': [r['reference'] for r in records]})
        own = [p for p in package_creates if p['productId'] == product['id']]
        if len(own) == 1:
            product['caseSize'], product['caseBarcode'] = own[0]['packing'], own[0]['caseBarcode']
        creates.append({'product': product, 'evidence': ref, 'retailSizeKey': size})

    for p in products:
        key = gtin(p.get('barcode'))
        references = snapshot['refsByProduct'].get(p['id'], {})
        if not key:
            reason = 'missing_barcode' if not clean(p.get('barcode')) else 'invalid_or_nonstandard_barcode'
            row = {'id': p['id'], 'barcode': p.get('barcode'), 'title': p['title'], 'reasons': [reason], 'references': references}
            # Only unmistakable test fixtures with no relationships/stock are removable automatically.
            if re.fullmatch(r'test\d+|testing', clean(p['title']), re.I) and not references and not p.get('stockQuantity'):
                deletes.append({'before': p, 'reason': 'unreferenced_test_fixture_with_invalid_barcode'})
            else:
                existing_review.append(row)
            continue
        if len(units[key]) != 1 or len(owners[key]) != 1:
            existing_review.append({'id': p['id'], 'barcode': p['barcode'], 'title': p['title'], 'reasons': ['existing_barcode_identity_collision'], 'references': references})
            continue
        evidence = sources.get(key, [])
        name, size, reasons, good = resolve([p['title']], evidence, p.get('packetSize'))
        known = {size_key(c['packageSize']) for c in packages[p['id']]}
        known.discard(None)
        if size and known and known != {size}:
            reasons.append('reviewed_packaging_size_conflict')
        if reasons:
            existing_review.append({'id': p['id'], 'barcode': p['barcode'], 'title': p['title'], 'proposedTitle': name,
                                    'proposedPacketSize': display_size(size) if size else '', 'reasons': sorted(set(reasons)), 'references': references,
                                    'evidence': [r['reference'] for r in evidence]})
            continue
        changes = {}
        title = normalized_title(name, size)
        if title != p['title']:
            changes['title'] = title
        if display_size(size) != p.get('packetSize'):
            changes['packetSize'] = display_size(size)
        if changes:
            updates.append({'productId': p['id'], 'barcode': p['barcode'], 'before': {k: p.get(k) for k in changes}, 'changes': changes,
                            'evidence': [r['reference'] for r in good], 'basis': 'barcode_matched_supplier' if good else 'explicit_existing_product_size'})
    return {'creates': creates, 'updates': updates, 'packageCreates': package_creates, 'deletes': deletes,
            'newReview': rejected, 'existingReview': existing_review,
            'summary': {'csvRows': len(csv_rows), 'liveProducts': len(products), 'existingCsvRows': matched_rows,
                        'newCanonicalCandidateGroups': len(groups), 'newProductsReady': len(creates), 'newPackagingReady': len(package_creates),
                        'existingProductsToUpdate': len(updates), 'testProductsToDelete': len(deletes),
                        'newReviewRecords': len(rejected), 'existingReviewRecords': len(existing_review),
                        'newReviewReasons': dict(Counter(r for row in rejected for r in row['reasons'])),
                        'existingReviewReasons': dict(Counter(r for row in existing_review for r in row['reasons']))}}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--snapshot', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    snapshot_bytes = args.snapshot.read_bytes()
    snapshot = json.loads(snapshot_bytes)
    path = ROOT / 'data_product/PRODUCT LIST.csv'
    with path.open(encoding='utf-8-sig', newline='') as f:
        csv_rows = list(csv.DictReader(f))
    sources, manifest = load_sources()
    manifest.append({'file': str(path.relative_to(ROOT)), 'sha256': digest(path.read_bytes())})
    plan = build_plan(snapshot, csv_rows, sources)
    plan.update({'version': 1, 'snapshotPath': str(args.snapshot.resolve()), 'snapshotSha256': digest(snapshot_bytes),
                 'sourceManifest': manifest, 'sourceIdentityCount': len(sources)})
    args.output.mkdir(parents=True, exist_ok=False)
    (args.output / 'plan.json').write_text(json.dumps(plan, ensure_ascii=False, indent=2) + '\n')
    csv_write(args.output / 'new_products_ready.csv', [{**r['product'], 'sourceBarcodes': r['evidence']['sourceBarcodes'], 'evidence': r['evidence']['evidence']} for r in plan['creates']],
              ['id', 'barcode', 'title', 'packetSize', 'caseSize', 'caseBarcode', 'sourceBarcodes', 'evidence'])
    csv_write(args.output / 'existing_product_changes.csv', [{'id': r['productId'], 'barcode': r['barcode'], 'oldTitle': r['before'].get('title'),
              'newTitle': r['changes'].get('title'), 'oldPacketSize': r['before'].get('packetSize'), 'newPacketSize': r['changes'].get('packetSize'), 'basis': r['basis'], 'evidence': r['evidence']} for r in plan['updates']],
              ['id', 'barcode', 'oldTitle', 'newTitle', 'oldPacketSize', 'newPacketSize', 'basis', 'evidence'])
    csv_write(args.output / 'new_products_review.csv', plan['newReview'], ['barcode', 'title', 'packetSize', 'sourceId', 'sourceIds', 'sourceBarcodes', 'status', 'reasons', 'evidence'])
    csv_write(args.output / 'existing_products_review.csv', plan['existingReview'], ['id', 'barcode', 'title', 'proposedTitle', 'proposedPacketSize', 'reasons', 'references', 'evidence'])
    csv_write(args.output / 'test_products_to_delete.csv', [{**r['before'], 'reason': r['reason']} for r in plan['deletes']], ['id', 'barcode', 'title', 'reason'])
    print(json.dumps(plan['summary'], indent=2))


if __name__ == '__main__':
    main()
