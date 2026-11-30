"""Validate the listing client's category measurement and build its platform form."""
from copy import deepcopy
from decimal import Decimal, InvalidOperation
import re


def _number_id(value):
    text = str(value or '')
    if not re.fullmatch(r'\d+', text):
        return None
    number = int(text)
    return number if 0 < number <= 9007199254740991 else None


def build_category_measure(prop, value):
    if not isinstance(value, dict) or not _number_id(value.get('templateId')):
        return None
    templates = [t for t in prop.get('measure_templates') or [] if isinstance(t, dict)
                 and str(t.get('template_id')) == str(value['templateId'])]
    if len(templates) != 1:
        return None
    template = templates[0]
    modules, supplied = template.get('value_modules'), value.get('moduleList')
    rules = template.get('input_rule') or {}
    if (not isinstance(modules, list) or not isinstance(supplied, list) or not 1 <= len(modules) <= 3
            or len(modules) != len(supplied) or rules.get('global_check_rules')
            or rules.get('dependency_check_rules') or template.get('measure_unit')):
        return None
    label = ''
    for module, item in zip(modules, supplied):
        if not isinstance(module, dict) or not isinstance(item, dict) or module.get('values'):
            return None
        if (not _number_id(module.get('module_id')) or str(module.get('module_id')) != str(item.get('moduleId'))
                or (module.get('prefix') or '') != item.get('prefix')
                or (module.get('suffix') or '') != item.get('suffix')):
            return None
        unit = item.get('unit')
        choices = [entry for entry in module.get('units') or [] if isinstance(entry, dict) and isinstance(unit, dict)
                   and _number_id(entry.get('unit_id')) is not None
                   and _number_id(entry.get('unit_id')) == _number_id(unit.get('value'))
                   and entry.get('unit_name') == unit.get('label')]
        raw = str(item.get('unitValue') or '')
        if len(choices) != 1 or not re.fullmatch(r'\d+(?:\.\d+)?', raw):
            return None
        rule = module.get('validate_rule') or {}
        kind = str(rule.get('data_type') or '').lower()
        if kind not in ('float', 'int', 'integer', 'number'):
            return None
        try:
            number = Decimal(raw)
            precision = int(rule['precision']) if rule.get('precision') is not None else None
            unit_rules = rule.get('unit_rules') or []
            if not isinstance(unit_rules, list) or any(not isinstance(r, dict) for r in unit_rules):
                return None
            matched = [r for r in unit_rules if str(r.get('unit_id')) == str(choices[0]['unit_id'])]
            if len(matched) != 1 and unit_rules:
                return None
            limits = matched[0] if matched else rule
            minimum = Decimal(str(limits['min'])) if limits.get('min') is not None else None
            maximum = Decimal(str(limits['max'])) if limits.get('max') is not None else None
            if (number < 0 or (precision is not None and precision >= 0 and len(raw.partition('.')[2]) > precision)
                    or (kind in ('int', 'integer') and number != number.to_integral_value())
                    or (minimum is not None and number < minimum)
                    or (maximum is not None and maximum > 0 and number > maximum)):
                return None
        except (InvalidOperation, TypeError, ValueError, KeyError):
            return None
        label += (item['prefix'] + raw + str(unit['label']) + item['suffix'])
    form = deepcopy(value)
    return {'value': form, 'options': [{'name': label, 'value': 0,
                                      'measureInfo': {**deepcopy(form), 'template_id': template['template_id']}}]}
