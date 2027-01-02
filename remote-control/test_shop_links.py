import unittest

from shop_links import match_shops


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
