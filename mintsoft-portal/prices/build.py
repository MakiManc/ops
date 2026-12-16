#!/usr/bin/env python3
"""
Turns the China stock price file into prices/china-stock-prices.json.

Run:  python3 -I prices/build.py <price file .xlsx> <portal-products.json> > prices/china-stock-prices.json

WHAT THE PRICE IS (Ross, 16 December 2026)

The file is Maki_Ramen_China_Stock_Price_File_2026-12-16.xlsx, exported from the 'Price
file' tab of the China order quote request sheet. Its prices are Cici's quotations.

Ross set this as the price for OUR OWN SITES, and chose the column "Est. price with duty
and VAT, before shipping": the latest goods price plus customs duty at 2.7% plus import
VAT at 20% on goods and duty. Both rates are the file's own stated assumptions. It still
excludes shipping (GBP 200 per CBM, no per-product volume on record).

Franchise sites pay that site price plus 10%. That is set by scripts/set-recharge-prices.ts
(npm run recharge) from what this file loads, not here.

The figure is rounded to the penny, half up. The file's own cell is unrounded (4.535232).

WHICH ROWS ARE PRICED

  Current   priced.
  Check     priced, and the file's note travels with the price so the report shows it.
  Open gap  NOT priced, even where the cell holds a number. The Maki Biru glasses carry 0
            and the 30*60*80 planter carries the 60*60*80 planter's 60 with no quotation:
            a near match is not a price, and 0 is not a price either.

Two rows are quoted per pack (chopsticks per 10 pairs, red sauce spoons per 50) and the
portal orders by the item. Ross, 16 December 2026: price them per item. So the pack price
is divided by the pack size read from the file's own Unit column -- one pair of chopsticks,
one spoon -- then rounded to the penny. Only products listed in PER_ITEM get that; any
other pack-quoted row stops the build, and tests/price-file.test.ts holds that line.

WHY THERE IS A HAND-WRITTEN MAP IN HERE

The portal's product names come from Mintsoft ("150ML LADLE - MRK011"); the file's come
from supplier quotations. Most match once case, punctuation and the site-code suffix are
normalised away. The rest are bridged by the ALIAS table below, each pair read by hand.
Fuzzy matching was tried in October and rejected: it paired a 2.0L tub with a 4L one and
a 900ml teapot with a 600ml one, which put confidently wrong numbers on a report.
"""
import json, re, sys, datetime
from decimal import Decimal, ROUND_HALF_UP
import openpyxl

SHEET = 'Price file'
HEADER_ROW = 9
PRICE_COLUMN = 'Est. price with duty and VAT, before shipping (£)'
GOODS_COLUMN = 'Latest price (£)'

# portal product name -> name in the price file, with a note where the pairing needs one.
ALIAS: dict[str, tuple[str, str | None]] = {
    'Ceramic teacups': ('ceramic tea cups', None),
    'DRINKS MENU COVERS - MRK001': ('Drink Menu Covers A5', None),
    'Donburi Plates': ('Donburi Plates with logo', None),
    'LANTERN WALL - MRK002': ('Lantern Wall (25*50cm)', None),
    'MENU COVERS - MRK001': ('Menu Covers A4', None),
    'MENU HOLDERS - MRK001': ('Menu Holders (A5)', None),
    'MILK TEA BOTTLE WITH LOGO - MRK002': ('Milk Tea Bottle with logo (500ml)', None),
    'Ramen Strainers': ('Ramen Strainers (12cm)', None),
    'Round Table': ('Round Table 900mm', None),
    'STRAW - MRK002': ('Straw (12*230mm)', None),
    # An Open gap row in the file, so this comes out unpriced with the file's reason.
    'SAKURA TREES PLANTERS WITH LOGO - 30*60*80 - MRK002': (
        'Sakura Trees Planters with logo (30*60*80cm)', None),
    'SAKURA TREES PLANTERS WITH LOGO - 60*60* 80 - MRK002': (
        'Sakura Trees Planters with logo (60*60*80cm)', None),
    # Copper-edged birch tops: the file carries a rectangle (1200x600) and a square (600x600).
    'RECTANGLE TABLETOP (COPPER) - MRK007': (
        'Wooden table top with copper edges, Birch wood (Rectangle) 1200x600', None),
    'WODDEN TABLE TOP WITH COPPER EDGES BIRCH WOOD (RECTANGLE) - MRK002': (
        'Wooden table top with copper edges, Birch wood (Rectangle) 1200x600', None),
    'Wodden table top with copper edges Birch wood (Rectangle)': (
        'Wooden table top with copper edges, Birch wood (Rectangle) 1200x600', None),
    'WODDEN TABLE TOP WITH COPPER EDGES BIRCH WOOD (RECTANGLE) - GOLDEN RIM - MRK008': (
        'Wooden table top with copper edges, Birch wood (Rectangle) 1200x600',
        'Priced as the rectangle copper-edged top. The file has no separate golden-rim price, '
        'so if the rim costs more this is under.',
    ),
    'Square Table Top (Copper)': (
        'Wooden table top with copper edges, Birch wood (Square) 600x600', None),
    'Wooden tabletop with copper edges Birch wood (Square)': (
        'Wooden table top with copper edges, Birch wood (Square) 600x600', None),
}

# Quoted per pack, priced per item (Ross, 16 December 2026). The pack size is read from
# the file's Unit column, never typed here, so a change of pack in the file carries through;
# the value is what the Unit must say, so a different pack stops the build instead.
PER_ITEM: dict[str, str] = {
    'Black Chopsticks': 'pack of 10 pairs',
    'Red Spoon for sauce': 'pack of 50',
}

# Products the file cannot price, for a reason the file itself does not give. Open gap
# rows need no entry here: their own note becomes the reason.
UNPRICED: dict[str, str] = {
    'ROUND TABLE - GOLDEN RIM  - MRK001':
        'The file prices plain 900mm and 1100mm round tables. No golden-rim price.',
    'Round Table Top (Copper)':
        'The file prices plain round tables; its copper-edged tops are the rectangle and the '
        'square. No copper-edged round top.',
    'ROUND TABLE BASE FOR SQUARE TABLE - MRK001':
        'Table bases are listed on every quotation with no price. Confirm whether the base '
        'is included in the table top price.',
}


def norm(s: object) -> str:
    """Case, punctuation, the Mintsoft site-code suffix and '&'. Nothing clever."""
    t = re.sub(r'\s*-?\s*mrk\s*0*\d+\s*', ' ', str(s or '').lower())
    t = re.sub(r'[^a-z0-9]+', ' ', t.replace('&', ' and '))
    return re.sub(r'\s+', ' ', t).strip()


def read_sheet(wb, name: str) -> list[dict]:
    """The product table, which starts below a title block of notes and assumptions."""
    ws = wb[name]
    rs = list(ws.iter_rows(min_row=HEADER_ROW, values_only=True))
    head = [str(c).strip() if c is not None else '' for c in rs[0]]
    for want in ('Product', 'Unit', GOODS_COLUMN, PRICE_COLUMN, 'Status', 'Note'):
        if want not in head:
            raise SystemExit(f'{name!r} has no {want!r} column in row {HEADER_ROW}. Has the layout changed?')
    return [dict(zip(head, r)) for r in rs[1:] if r[1] is not None and str(r[1]).strip()]


def as_date(v: object) -> str | None:
    if v is None or str(v).strip() == '':
        return None
    if isinstance(v, datetime.datetime):
        return v.date().isoformat()
    if isinstance(v, datetime.date):
        return v.isoformat()
    return str(v)[:10]


def penny(v: object) -> float:
    """To the penny, half up, as money rounds. Decimal from the repr, not the binary float."""
    return float(Decimal(repr(float(v))).quantize(Decimal('0.01'), rounding=ROUND_HALF_UP))


def text(v: object) -> str | None:
    # The file's notes name the mailbox a quotation was not shared with. An address has no
    # place in a committed file or on a report, and the sentence reads fine without it.
    t = re.sub(r'\s*with\s+\S+@\S+?(?=[.,;]?(\s|$))', '', str(v).strip()) if v is not None else ''
    return t or None


def main(xlsx: str, products: list[str]) -> dict:
    wb = openpyxl.load_workbook(xlsx, data_only=True, read_only=True)
    rows = read_sheet(wb, SHEET)

    by_name: dict[str, dict] = {}
    for r in rows:
        by_name[str(r['Product']).strip()] = r
    by_norm: dict[str, dict] = {}
    for name, r in by_name.items():
        by_norm.setdefault(norm(name), r)

    priced, unpriced = [], []
    for product in products:
        if product in UNPRICED:
            unpriced.append({'product': product, 'reason': UNPRICED[product]})
            continue

        note = None
        if product in ALIAS:
            file_name, note = ALIAS[product]
            row = by_name.get(file_name)
            if row is None:
                raise SystemExit(f'alias target not in {SHEET}: {file_name!r} (for {product!r})')
            match = 'alias'
        else:
            row = by_norm.get(norm(product))
            if row is None:
                raise SystemExit(
                    f'{product!r} is neither matched, aliased nor listed as unpriced. '
                    'Add it to ALIAS or to UNPRICED with a reason.'
                )
            match = 'exact'

        status = text(row['Status']) or ''
        file_note = text(row['Note'])
        price = row[PRICE_COLUMN]
        goods = row[GOODS_COLUMN]
        if status == 'Open gap' or price in (None, '') or float(price) <= 0:
            unpriced.append({
                'product': product,
                'reason': file_note or 'The price file has no price for this line.',
            })
            continue

        unit = text(row['Unit'])
        pack = re.fullmatch(r'pack of (\d+)\b.*', unit or '', re.I)
        pack_size = None
        if pack:
            if product not in PER_ITEM:
                raise SystemExit(
                    f'{product!r} is quoted per {unit!r}. Add it to PER_ITEM to price it per '
                    'item, or to UNPRICED.'
                )
            if unit != PER_ITEM[product]:
                raise SystemExit(f'{product!r}: the file now says {unit!r}, not {PER_ITEM[product]!r}. Check the pack.')
            pack_size = int(pack.group(1))
            price = float(price) / pack_size
            goods = float(goods) / pack_size
            unit = f'item (from {unit} at \u00a3{penny(row[PRICE_COLUMN])})'
        elif product in PER_ITEM:
            raise SystemExit(f'{product!r} is in PER_ITEM but the file no longer quotes it per pack.')

        flags = f'Check: {file_note}' if status == 'Check' and file_note else (
            'Check: the price file marks this line to be checked.' if status == 'Check' else file_note)
        site = penny(price)
        priced.append({
            'product': product,
            'fileProduct': str(row['Product']).strip(),
            'match': match,
            'unitPrice': site,
            'goodsPrice': round(float(goods), 4),
            'packSize': pack_size,
            'currency': 'GBP',
            'unit': unit,
            'spec': None,
            'docDate': as_date(row.get('Quotation date')),
            'orderNo': None,
            'source': text(row.get('Quotation / order')) or 'China stock price file 2026-12-16',
            'status': status,
            'distinctPrices': 1,
            'lowest': site,
            'highest': site,
            'flags': flags,
            'note': note,
        })

    priced.sort(key=lambda p: p['product'])
    unpriced.sort(key=lambda p: p['product'])
    return {
        'basis': 'landed',
        'description':
            'Site price: the latest goods price from Cici\'s quotations plus estimated customs '
            'duty (2.7%) and import VAT (20% on goods and duty), before shipping. Excludes '
            'freight, quoted at GBP 200 per CBM with no per-product volume on record. '
            'Franchise sites pay this plus 10%.',
        'sourceFile': 'China stock price file 2026-12-16',
        'sourceSheet': f'{SHEET}: {PRICE_COLUMN}',
        'compiled': '2026-12-16',
        'priced': priced,
        'unpriced': unpriced,
    }


if __name__ == '__main__':
    if len(sys.argv) != 3:
        raise SystemExit('usage: build.py <China_Stock_Price_File.xlsx> <portal-products.json>')
    # Mercium products only.
    #
    # The China Stock Price File prices goods imported from China and held by Mercium.
    # Stock in the warehouse with no WMS is not in it and never will be, so feeding those
    # products in made the build exit on the first one -- "'Cup' is neither matched,
    # aliased nor listed as unpriced" -- and the JSON could not be regenerated at all.
    # Listing 34 of them under UNPRICED would have been a lie about why they have no
    # price: they are absent from the file by scope, not by omission.
    #
    # supply_route is read defensively: a products dump taken before the column existed
    # has none, and every product in it was Mercium's.
    rows = json.load(open(sys.argv[2]))[0]['results']
    names = [
        r['name'] for r in rows
        if r['active'] and r.get('supply_route', 'mercium') != 'email'
    ]
    skipped = sum(1 for r in rows if r['active'] and r.get('supply_route') == 'email')
    if skipped:
        print(
            f'Skipped {skipped} product(s) held outside Mercium: the price file does not '
            'cover that warehouse.',
            file=sys.stderr,
        )
    out = main(sys.argv[1], names)
    print(json.dumps(out, indent=2, ensure_ascii=False))
