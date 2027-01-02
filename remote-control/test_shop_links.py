import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

from shop_links import ShopLinkSync, match_shops


class DirectoryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        credential = Path(tmp.name) / 'read'
        credential.write_text('test-only', encoding='utf8')
        self.config = {'LISTING_SHOP_DIRECTORY_BASE': 'http://127.0.0.1:8080/',
                       'LISTING_SHOP_DIRECTORY_TOKEN_FILE': str(credential)}
        self.sync = ShopLinkSync.configured(object(), self.config)
        self.shop = dict(platformShopId='103', shopName='丙', available=True)

    def read(self, body):
        reader = self.sync.read_inventory
        response = io.BytesIO(json.dumps(body).encode())
        response.status = 200
        with patch.object(reader.opener, 'open', return_value=response) as send:
            result = reader()
            request = send.call_args.args[0]
            self.assertEqual(request.get_method(), 'GET')
            self.assertEqual(request.full_url, 'http://127.0.0.1:8080/api/v1/marketing/shops')
            self.assertIsNone(request.data)
            self.assertEqual(request.get_header('Authorization'), 'Bearer test-only')
            return result

    def test_read_only_current_contract(self):
        self.assertEqual(self.read({'shops': [dict(self.shop, deviceName='Mac')]}), [('103', '丙', True)])
        self.assertEqual(self.read({'shops': []}), [])

    def test_reject_partial_snapshot_without_hiding_conflicts(self):
        for body in [None, {}, {'shops': [self.shop, None]},
                     {'shops': [self.shop, dict(self.shop, platformShopId=103)]},
                     {'shops': [dict(self.shop, available='false')]}]:
            with self.assertRaises(ValueError):
                self.read(body)

    def test_unauthorized_does_not_fall_back(self):
        reader = self.sync.read_inventory
        with patch.object(reader.opener, 'open', side_effect=HTTPError('local', 403, '', {}, None)) as send:
            with self.assertRaises(HTTPError):
                reader()
            send.assert_called_once()

    def test_upgrade_and_invalid_config(self):
        self.assertIsNone(ShopLinkSync.configured(None, {}))
        for config in [{'LISTING_SHOP_DIRECTORY_BASE': v} for v in
                       ['http://remote.invalid', 'https://host/wrong', 'https://user@host', '']]:
            with self.assertRaises(ValueError):
                ShopLinkSync.configured(object(), {**self.config, **config})
        with self.assertRaises(ValueError):
            ShopLinkSync.configured(None, self.config)
        with self.assertRaises(ValueError):
            ShopLinkSync.configured(object(), {**self.config, 'LISTING_SHOP_DIRECTORY_INTERVAL': '0'})


class ShopMatchingTests(unittest.TestCase):
    def test_new_shop_seen_from_either_side_and_replayed(self):
        catalog = [('11', '甲'), ('12', '乙')]
        inventory = [('101', '甲', True), ('102', '乙', True)]
        original = {'11': '101'}
        self.assertEqual(match_shops(catalog, inventory[:1], original)[0], {})
        self.assertEqual(match_shops(catalog[:1], inventory, original)[0], {})
        self.assertEqual(match_shops(catalog, inventory, original), ({'12': '102'}, {}))
        self.assertEqual(match_shops(catalog, inventory, {**original, '12': '102'}), ({}, {}))
        self.assertEqual(original, {'11': '101'})

    def test_repeated_profiles_same_identity_and_temporarily_unavailable(self):
        catalog = [('11', '甲')] * 2
        shops = [('101', '甲', False)]
        self.assertEqual(match_shops(catalog, shops, {})[0], {})
        self.assertEqual(match_shops(catalog, shops + [('101', '甲', True)], {}), ({'11': '101'}, {}))

    def test_name_collision_either_side_never_disables_unrelated_shops(self):
        for left, right in [
            ([('15', '甲')], []), ([], [('105', '甲', False)]),
            ([('11', '丙')], []), ([], [('101', '丙', True)])
        ]:
            catalog = [('11', '甲'), ('12', '乙')] + left
            inventory = [('101', '甲', True), ('102', '乙', True)] + right
            new, reasons = match_shops(catalog, inventory, {})
            self.assertEqual(new, {'12': '102'})
            self.assertIn('11', reasons)

    def test_rename_never_overwrites_or_reuses_known_number(self):
        known = {'11': '101'}
        new, reasons = match_shops([('11', '乙'), ('12', '甲')],
                                   [('101', '甲', True), ('102', '乙', True)], known)
        self.assertEqual(new, {})
        self.assertIn('12', reasons)
        self.assertEqual(known, {'11': '101'})

    def test_no_fuzzy_matches_or_empty_identifiers(self):
        catalog = [('11', '甲'), ('12', '乙'), ('13', '丁店'), ('14', '   ')]
        inventory = [('001', '甲', True), ('2', '乙 ', True), ('13', '丁', True), ('14', '   ', True)]
        self.assertFalse(match_shops(catalog, inventory, {})[0])
