import pathlib
import re

import pytest

import click
from click.testing import CliRunner

ROOT = pathlib.Path(__file__).resolve().parent.parent


def message_of(param_type, value):
    with pytest.raises(click.BadParameter) as caught:
        param_type.convert(value, None, None)
    return caught.value.message


def values(param_type, text):
    return [item.value for item in param_type.shell_complete(click.Context(click.Command("x")), None, text)]


# ---- DurationParamType
def test_duration_is_a_param_type_with_its_name():
    assert isinstance(click.DURATION, click.types.DurationParamType) and isinstance(click.DURATION, click.ParamType)
    assert click.DURATION.name == "duration"


@pytest.mark.parametrize(("value", "expected"), [('45s', 45), ('10m', 600), ('2h', 7200), ('1d', 86400), ('1h30m', 5400), ('30m1h', 5400), ('1d12h5s', 129605), ('90', 90), ('0', 0), (90, 90)])
def test_duration_accepts(value, expected):
    assert click.DURATION.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('', 'E501', None), ('abc', 'E501', None), ('5m5m', 'E501', None), ('3w', 'E501', None), ('1.5h', 'E501', None), ('-5s', 'E501', None), ('5 m', 'E501', None), (-5, 'E501', None)])
def test_duration_refuses_with_its_codes(value, code, owner):
    message = message_of(click.DURATION, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('', 'E501', None), ('abc', 'E501', None), ('5m5m', 'E501', None), ('3w', 'E501', None), ('1.5h', 'E501', None), ('-5s', 'E501', None), ('5 m', 'E501', None), (-5, 'E501', None)])
def test_duration_names_the_value_it_got(value, code, owner):
    assert message_of(click.DURATION, value).endswith(f"(got {value!r})")


def test_duration_ignores_spaces_around_the_text():
    assert click.DURATION.convert('  45s  ', None, None) == 45


def test_duration_with_settings_0():
    param_type = click.types.DurationParamType(max=7200)
    for value, expected in [('2h', 7200), ('119m', 7140)]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('121m', 'E502', None), ('7201', 'E502', None), ('3w', 'E501', None)]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_duration_completes():
    assert values(click.DURATION, "") == ['30s', '5m', '1h', '1d']
    assert values(click.DURATION, '3') == ['30s']
    assert values(click.DURATION, "~") == []


def test_duration_info_dict_holds_the_codes_and_settings():
    assert click.DURATION.to_info_dict() == {'param_type': 'Duration', 'name': 'duration', 'since': '9.0', 'codes': ['E501', 'E502'], 'max': None}


def make_duration(**kwargs):
    @click.command()
    @click.duration_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_duration_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_duration(), ["--v", '2m'])
    assert result.exit_code == 0 and result.output == '120\n'
    assert "--v DURATION" in CliRunner().invoke(make_duration(), ["--help"]).output


def test_duration_option_refuses_with_the_code():
    result = CliRunner().invoke(make_duration(), ["--v", '3w'])
    assert result.exit_code == 2 and "E501: " in result.output


def test_duration_option_completes_its_value():
    run = make_duration()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['30s', '5m', '1h', '1d']


# ---- SizeParamType
def test_size_is_a_param_type_with_its_name():
    assert isinstance(click.SIZE, click.types.SizeParamType) and isinstance(click.SIZE, click.ParamType)
    assert click.SIZE.name == "size"


@pytest.mark.parametrize(("value", "expected"), [('10', 10), ('10B', 10), ('1kB', 1000), ('1KiB', 1024), ('1.5MiB', 1572864), ('2 GB', 2000000000)])
def test_size_accepts(value, expected):
    assert click.SIZE.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('', 'E511', None), ('10kb', 'E511', None), ('1TB', 'E511', None), ('-1B', 'E511', None), ('abc', 'E511', None), ('1.5.2B', 'E511', None)])
def test_size_refuses_with_its_codes(value, code, owner):
    message = message_of(click.SIZE, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('', 'E511', None), ('10kb', 'E511', None), ('1TB', 'E511', None), ('-1B', 'E511', None), ('abc', 'E511', None), ('1.5.2B', 'E511', None)])
def test_size_names_the_value_it_got(value, code, owner):
    assert message_of(click.SIZE, value).endswith(f"(got {value!r})")


def test_size_ignores_spaces_around_the_text():
    assert click.SIZE.convert('  10  ', None, None) == 10


def test_size_with_settings_0():
    param_type = click.types.SizeParamType(max=1000)
    for value, expected in [('1kB', 1000)]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('1KiB', 'E512', None), ('x', 'E511', None)]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_size_completes():
    assert values(click.SIZE, "") == ['1kB', '1MiB', '1GiB']
    assert values(click.SIZE, '1') == ['1kB', '1MiB', '1GiB']
    assert values(click.SIZE, "~") == []


def test_size_info_dict_holds_the_codes_and_settings():
    assert click.SIZE.to_info_dict() == {'param_type': 'Size', 'name': 'size', 'since': '9.0', 'codes': ['E511', 'E512'], 'max': None}


def make_size(**kwargs):
    @click.command()
    @click.size_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_size_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_size(), ["--v", '1KiB'])
    assert result.exit_code == 0 and result.output == '1024\n'
    assert "--v SIZE" in CliRunner().invoke(make_size(), ["--help"]).output


def test_size_option_refuses_with_the_code():
    result = CliRunner().invoke(make_size(), ["--v", '1TB'])
    assert result.exit_code == 2 and "E511: " in result.output


def test_size_option_completes_its_value():
    run = make_size()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['1kB', '1MiB', '1GiB']


# ---- PercentParamType
def test_percent_is_a_param_type_with_its_name():
    assert isinstance(click.PERCENT, click.types.PercentParamType) and isinstance(click.PERCENT, click.ParamType)
    assert click.PERCENT.name == "percent"


@pytest.mark.parametrize(("value", "expected"), [('50%', 0.5), ('12.5%', 0.125), ('0.25', 0.25), ('1', 1.0), ('100%', 1.0), ('0%', 0.0)])
def test_percent_accepts(value, expected):
    assert click.PERCENT.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('', 'E521', None), ('abc', 'E521', None), ('-5%', 'E521', None), ('%', 'E521', None), ('150%', 'E522', None), ('1.5', 'E522', None)])
def test_percent_refuses_with_its_codes(value, code, owner):
    message = message_of(click.PERCENT, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('', 'E521', None), ('abc', 'E521', None), ('-5%', 'E521', None), ('%', 'E521', None), ('150%', 'E522', None), ('1.5', 'E522', None)])
def test_percent_names_the_value_it_got(value, code, owner):
    assert message_of(click.PERCENT, value).endswith(f"(got {value!r})")


def test_percent_ignores_spaces_around_the_text():
    assert click.PERCENT.convert('  50%  ', None, None) == 0.5


def test_percent_with_settings_0():
    param_type = click.types.PercentParamType(max=2.0)
    for value, expected in [('150%', 1.5), ('200%', 2.0)]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('250%', 'E522', None), ('x', 'E521', None)]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_percent_completes():
    assert values(click.PERCENT, "") == ['10%', '50%', '100%']
    assert values(click.PERCENT, '1') == ['10%', '100%']
    assert values(click.PERCENT, "~") == []


def test_percent_info_dict_holds_the_codes_and_settings():
    assert click.PERCENT.to_info_dict() == {'param_type': 'Percent', 'name': 'percent', 'since': '9.0', 'codes': ['E521', 'E522'], 'max': 1.0}


def make_percent(**kwargs):
    @click.command()
    @click.percent_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_percent_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_percent(), ["--v", '50%'])
    assert result.exit_code == 0 and result.output == '0.5\n'
    assert "--v PERCENT" in CliRunner().invoke(make_percent(), ["--help"]).output


def test_percent_option_refuses_with_the_code():
    result = CliRunner().invoke(make_percent(), ["--v", 'abc'])
    assert result.exit_code == 2 and "E521: " in result.output


def test_percent_option_completes_its_value():
    run = make_percent()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['10%', '50%', '100%']


# ---- FrequencyParamType
def test_frequency_is_a_param_type_with_its_name():
    assert isinstance(click.FREQUENCY, click.types.FrequencyParamType) and isinstance(click.FREQUENCY, click.ParamType)
    assert click.FREQUENCY.name == "frequency"


@pytest.mark.parametrize(("value", "expected"), [('50Hz', 50.0), ('2.4GHz', 2400000000.0), ('1 kHz', 1000.0), ('100', 100.0)])
def test_frequency_accepts(value, expected):
    assert click.FREQUENCY.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('', 'E531', None), ('5hz', 'E531', None), ('GHz', 'E531', None), ('-1Hz', 'E531', None)])
def test_frequency_refuses_with_its_codes(value, code, owner):
    message = message_of(click.FREQUENCY, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('', 'E531', None), ('5hz', 'E531', None), ('GHz', 'E531', None), ('-1Hz', 'E531', None)])
def test_frequency_names_the_value_it_got(value, code, owner):
    assert message_of(click.FREQUENCY, value).endswith(f"(got {value!r})")


def test_frequency_ignores_spaces_around_the_text():
    assert click.FREQUENCY.convert('  50Hz  ', None, None) == 50.0


def test_frequency_with_settings_0():
    param_type = click.types.FrequencyParamType(minimum=1000)
    for value, expected in [('1kHz', 1000.0)]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('500Hz', 'E532', None), ('x', 'E531', None)]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_frequency_completes():
    assert values(click.FREQUENCY, "") == ['50Hz', '1kHz', '2.4GHz']
    assert values(click.FREQUENCY, '5') == ['50Hz']
    assert values(click.FREQUENCY, "~") == []


def test_frequency_info_dict_holds_the_codes_and_settings():
    assert click.FREQUENCY.to_info_dict() == {'param_type': 'Frequency', 'name': 'frequency', 'since': '9.0', 'codes': ['E531', 'E532'], 'minimum': None}


def make_frequency(**kwargs):
    @click.command()
    @click.frequency_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_frequency_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_frequency(), ["--v", '2.4GHz'])
    assert result.exit_code == 0 and result.output == '2400000000.0\n'
    assert "--v FREQUENCY" in CliRunner().invoke(make_frequency(), ["--help"]).output


def test_frequency_option_refuses_with_the_code():
    result = CliRunner().invoke(make_frequency(), ["--v", '5hz'])
    assert result.exit_code == 2 and "E531: " in result.output


def test_frequency_option_completes_its_value():
    run = make_frequency()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['50Hz', '1kHz', '2.4GHz']


# ---- SiCountParamType
def test_si_count_is_a_param_type_with_its_name():
    assert isinstance(click.SI_COUNT, click.types.SiCountParamType) and isinstance(click.SI_COUNT, click.ParamType)
    assert click.SI_COUNT.name == "si_count"


@pytest.mark.parametrize(("value", "expected"), [('5', 5), ('2k', 2000), ('1.5M', 1500000), ('3G', 3000000000), ('0', 0)])
def test_si_count_accepts(value, expected):
    assert click.SI_COUNT.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('', 'E541', None), ('2K', 'E541', None), ('1.5', 'E541', None), ('-1', 'E541', None), ('kM', 'E541', None)])
def test_si_count_refuses_with_its_codes(value, code, owner):
    message = message_of(click.SI_COUNT, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('', 'E541', None), ('2K', 'E541', None), ('1.5', 'E541', None), ('-1', 'E541', None), ('kM', 'E541', None)])
def test_si_count_names_the_value_it_got(value, code, owner):
    assert message_of(click.SI_COUNT, value).endswith(f"(got {value!r})")


def test_si_count_ignores_spaces_around_the_text():
    assert click.SI_COUNT.convert('  5  ', None, None) == 5


def test_si_count_with_settings_0():
    param_type = click.types.SiCountParamType(max=1000)
    for value, expected in [('1k', 1000)]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('2k', 'E542', None), ('x', 'E541', None)]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_si_count_completes():
    assert values(click.SI_COUNT, "") == ['1k', '1M', '1G']
    assert values(click.SI_COUNT, '1') == ['1k', '1M', '1G']
    assert values(click.SI_COUNT, "~") == []


def test_si_count_info_dict_holds_the_codes_and_settings():
    assert click.SI_COUNT.to_info_dict() == {'param_type': 'SiCount', 'name': 'si_count', 'since': '9.0', 'codes': ['E541', 'E542'], 'max': None}


def make_si_count(**kwargs):
    @click.command()
    @click.si_count_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_si_count_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_si_count(), ["--v", '2k'])
    assert result.exit_code == 0 and result.output == '2000\n'
    assert "--v SI_COUNT" in CliRunner().invoke(make_si_count(), ["--help"]).output


def test_si_count_option_refuses_with_the_code():
    result = CliRunner().invoke(make_si_count(), ["--v", '2K'])
    assert result.exit_code == 2 and "E541: " in result.output


def test_si_count_option_completes_its_value():
    run = make_si_count()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['1k', '1M', '1G']


# ---- RateParamType
def test_rate_is_a_param_type_with_its_name():
    assert isinstance(click.RATE, click.types.RateParamType) and isinstance(click.RATE, click.ParamType)
    assert click.RATE.name == "rate"


@pytest.mark.parametrize(("value", "expected"), [('10/s', 10.0), ('60/m', 1.0), ('3600/h', 1.0), ('5k/s', 5000.0), ('86400/d', 1.0)])
def test_rate_accepts(value, expected):
    assert click.RATE.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('10', 'E551', None), ('10/x', 'E551', None), ('/s', 'E541', 'SiCountParamType'), ('2K/s', 'E541', 'SiCountParamType')])
def test_rate_refuses_with_its_codes(value, code, owner):
    message = message_of(click.RATE, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('10', 'E551', None), ('10/x', 'E551', None), ('/s', 'E541', 'SiCountParamType'), ('2K/s', 'E541', 'SiCountParamType')])
def test_rate_names_a_value_it_got(value, code, owner):
    assert re.search(r"\(got .*\)$", message_of(click.RATE, value))


def test_rate_ignores_spaces_around_the_text():
    assert click.RATE.convert('  10/s  ', None, None) == 10.0


def test_rate_completes():
    assert values(click.RATE, "") == ['10/s', '100/m', '1k/h']
    assert values(click.RATE, '1') == ['10/s', '100/m', '1k/h']
    assert values(click.RATE, "~") == []


def test_rate_info_dict_holds_the_codes_and_settings():
    assert click.RATE.to_info_dict() == {'param_type': 'Rate', 'name': 'rate', 'since': '9.0', 'codes': ['E551']}


def make_rate(**kwargs):
    @click.command()
    @click.rate_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_rate_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_rate(), ["--v", '60/m'])
    assert result.exit_code == 0 and result.output == '1.0\n'
    assert "--v RATE" in CliRunner().invoke(make_rate(), ["--help"]).output


def test_rate_option_refuses_with_the_code():
    result = CliRunner().invoke(make_rate(), ["--v", '10'])
    assert result.exit_code == 2 and "E551: " in result.output


def test_rate_option_completes_its_value():
    run = make_rate()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['10/s', '100/m', '1k/h']


# ---- DurationRangeParamType
def test_duration_range_is_a_param_type_with_its_name():
    assert isinstance(click.DURATION_RANGE, click.types.DurationRangeParamType) and isinstance(click.DURATION_RANGE, click.ParamType)
    assert click.DURATION_RANGE.name == "duration_range"


@pytest.mark.parametrize(("value", "expected"), [('5m-1h', (300, 3600)), ('30s-30s', (30, 30)), ('1h - 2h', (3600, 7200)), ('90-120', (90, 120))])
def test_duration_range_accepts(value, expected):
    assert click.DURATION_RANGE.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('5m', 'E561', None), ('5m-1h-2h', 'E561', None), ('', 'E561', None), ('1h-5m', 'E562', None), ('x-5m', 'E501', 'DurationParamType')])
def test_duration_range_refuses_with_its_codes(value, code, owner):
    message = message_of(click.DURATION_RANGE, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('5m', 'E561', None), ('5m-1h-2h', 'E561', None), ('', 'E561', None), ('1h-5m', 'E562', None), ('x-5m', 'E501', 'DurationParamType')])
def test_duration_range_names_a_value_it_got(value, code, owner):
    assert re.search(r"\(got .*\)$", message_of(click.DURATION_RANGE, value))


def test_duration_range_ignores_spaces_around_the_text():
    assert click.DURATION_RANGE.convert('  5m-1h  ', None, None) == (300, 3600)


def test_duration_range_with_settings_0():
    param_type = click.types.DurationRangeParamType(max=600)
    for value, expected in [('1m-10m', (60, 600))]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('5m-1h', 'E502', 'DurationParamType')]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_duration_range_completes():
    assert values(click.DURATION_RANGE, "") == ['5m-1h']
    assert values(click.DURATION_RANGE, '5') == ['5m-1h']
    assert values(click.DURATION_RANGE, "~") == []


def test_duration_range_info_dict_holds_the_codes_and_settings():
    assert click.DURATION_RANGE.to_info_dict() == {'param_type': 'DurationRange', 'name': 'duration_range', 'since': '9.0', 'codes': ['E561', 'E562'], 'max': None}


def make_duration_range(**kwargs):
    @click.command()
    @click.duration_range_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_duration_range_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_duration_range(), ["--v", '5m-1h'])
    assert result.exit_code == 0 and result.output == '(300, 3600)\n'
    assert "--v DURATION_RANGE" in CliRunner().invoke(make_duration_range(), ["--help"]).output


def test_duration_range_option_refuses_with_the_code():
    result = CliRunner().invoke(make_duration_range(), ["--v", '5m'])
    assert result.exit_code == 2 and "E561: " in result.output


def test_duration_range_option_completes_its_value():
    run = make_duration_range()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['5m-1h']


# ---- TimeoutParamType
def test_timeout_is_a_param_type_with_its_name():
    assert isinstance(click.TIMEOUT, click.types.TimeoutParamType) and isinstance(click.TIMEOUT, click.ParamType)
    assert click.TIMEOUT.name == "timeout"


@pytest.mark.parametrize(("value", "expected"), [('none', None), ('INF', None), ('30s', 30), ('0', 0), ('2m', 120)])
def test_timeout_accepts(value, expected):
    assert click.TIMEOUT.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('abc', 'E501', 'DurationParamType'), ('', 'E501', 'DurationParamType')])
def test_timeout_refuses_with_its_codes(value, code, owner):
    message = message_of(click.TIMEOUT, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('abc', 'E501', 'DurationParamType'), ('', 'E501', 'DurationParamType')])
def test_timeout_names_a_value_it_got(value, code, owner):
    assert re.search(r"\(got .*\)$", message_of(click.TIMEOUT, value))


def test_timeout_ignores_spaces_around_the_text():
    assert click.TIMEOUT.convert('  none  ', None, None) == None


def test_timeout_with_settings_0():
    param_type = click.types.TimeoutParamType(allow_zero=False)
    for value, expected in [('30s', 30), ('none', None)]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('0', 'E571', None), ('0s', 'E571', None)]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_timeout_with_settings_1():
    param_type = click.types.TimeoutParamType(max=60)
    for value, expected in [('60', 60)]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('2m', 'E502', 'DurationParamType')]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_timeout_completes():
    assert values(click.TIMEOUT, "") == ['none', '30s', '5m']
    assert values(click.TIMEOUT, 'n') == ['none']
    assert values(click.TIMEOUT, "~") == []


def test_timeout_info_dict_holds_the_codes_and_settings():
    assert click.TIMEOUT.to_info_dict() == {'param_type': 'Timeout', 'name': 'timeout', 'since': '9.0', 'codes': ['E571'], 'allow_zero': True, 'max': None}


def make_timeout(**kwargs):
    @click.command()
    @click.timeout_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_timeout_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_timeout(), ["--v", 'none'])
    assert result.exit_code == 0 and result.output == 'None\n'
    assert "--v TIMEOUT" in CliRunner().invoke(make_timeout(), ["--help"]).output


def test_timeout_option_refuses_with_the_code():
    result = CliRunner().invoke(make_timeout(), ["--v", 'abc'])
    assert result.exit_code == 2 and "E501: " in result.output


def test_timeout_option_completes_its_value():
    run = make_timeout()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['none', '30s', '5m']


# ---- RetryParamType
def test_retry_is_a_param_type_with_its_name():
    assert isinstance(click.RETRY, click.types.RetryParamType) and isinstance(click.RETRY, click.ParamType)
    assert click.RETRY.name == "retry"


@pytest.mark.parametrize(("value", "expected"), [('3x5s', (3, 5)), ('10x1m', (10, 60)), ('1x90', (1, 90))])
def test_retry_accepts(value, expected):
    assert click.RETRY.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('3', 'E581', None), ('x5s', 'E581', None), ('ax5s', 'E581', None), ('0x5s', 'E582', None), ('11x5s', 'E582', None), ('3x', 'E501', 'DurationParamType'), ('3xabc', 'E501', 'DurationParamType')])
def test_retry_refuses_with_its_codes(value, code, owner):
    message = message_of(click.RETRY, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('3', 'E581', None), ('x5s', 'E581', None), ('ax5s', 'E581', None), ('0x5s', 'E582', None), ('11x5s', 'E582', None), ('3x', 'E501', 'DurationParamType'), ('3xabc', 'E501', 'DurationParamType')])
def test_retry_names_a_value_it_got(value, code, owner):
    assert re.search(r"\(got .*\)$", message_of(click.RETRY, value))


def test_retry_ignores_spaces_around_the_text():
    assert click.RETRY.convert('  3x5s  ', None, None) == (3, 5)


def test_retry_with_settings_0():
    param_type = click.types.RetryParamType(max_count=3)
    for value, expected in [('3x5s', (3, 5))]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('4x5s', 'E582', None)]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_retry_completes():
    assert values(click.RETRY, "") == ['3x5s']
    assert values(click.RETRY, '3') == ['3x5s']
    assert values(click.RETRY, "~") == []


def test_retry_info_dict_holds_the_codes_and_settings():
    assert click.RETRY.to_info_dict() == {'param_type': 'Retry', 'name': 'retry', 'since': '9.0', 'codes': ['E581', 'E582'], 'max_count': 10}


def make_retry(**kwargs):
    @click.command()
    @click.retry_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_retry_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_retry(), ["--v", '3x5s'])
    assert result.exit_code == 0 and result.output == '(3, 5)\n'
    assert "--v RETRY" in CliRunner().invoke(make_retry(), ["--help"]).output


def test_retry_option_refuses_with_the_code():
    result = CliRunner().invoke(make_retry(), ["--v", '3'])
    assert result.exit_code == 2 and "E581: " in result.output


def test_retry_option_completes_its_value():
    run = make_retry()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['3x5s']


def test_every_refusal_goes_through_the_one_helper(monkeypatch):
    seen = []
    original = click.types._ck_refuse

    def spy(owner, code, text, param, ctx, value):
        seen.append((type(owner).__name__, code))
        return original(owner, code, text, param, ctx, value)

    monkeypatch.setattr(click.types, "_ck_refuse", spy)
    cases = [('DURATION', '', 'E501', 'DurationParamType'), ('DURATION', 'abc', 'E501', 'DurationParamType'), ('DURATION', '5m5m', 'E501', 'DurationParamType'), ('DURATION', '3w', 'E501', 'DurationParamType'), ('DURATION', '1.5h', 'E501', 'DurationParamType'), ('DURATION', '-5s', 'E501', 'DurationParamType'), ('DURATION', '5 m', 'E501', 'DurationParamType'), ('DURATION', -5, 'E501', 'DurationParamType'), ('SIZE', '', 'E511', 'SizeParamType'), ('SIZE', '10kb', 'E511', 'SizeParamType'), ('SIZE', '1TB', 'E511', 'SizeParamType'), ('SIZE', '-1B', 'E511', 'SizeParamType'), ('SIZE', 'abc', 'E511', 'SizeParamType'), ('SIZE', '1.5.2B', 'E511', 'SizeParamType'), ('PERCENT', '', 'E521', 'PercentParamType'), ('PERCENT', 'abc', 'E521', 'PercentParamType'), ('PERCENT', '-5%', 'E521', 'PercentParamType'), ('PERCENT', '%', 'E521', 'PercentParamType'), ('PERCENT', '150%', 'E522', 'PercentParamType'), ('PERCENT', '1.5', 'E522', 'PercentParamType'), ('FREQUENCY', '', 'E531', 'FrequencyParamType'), ('FREQUENCY', '5hz', 'E531', 'FrequencyParamType'), ('FREQUENCY', 'GHz', 'E531', 'FrequencyParamType'), ('FREQUENCY', '-1Hz', 'E531', 'FrequencyParamType'), ('SI_COUNT', '', 'E541', 'SiCountParamType'), ('SI_COUNT', '2K', 'E541', 'SiCountParamType'), ('SI_COUNT', '1.5', 'E541', 'SiCountParamType'), ('SI_COUNT', '-1', 'E541', 'SiCountParamType'), ('SI_COUNT', 'kM', 'E541', 'SiCountParamType'), ('RATE', '10', 'E551', 'RateParamType'), ('RATE', '10/x', 'E551', 'RateParamType'), ('RATE', '/s', 'E541', 'SiCountParamType'), ('RATE', '2K/s', 'E541', 'SiCountParamType'), ('DURATION_RANGE', '5m', 'E561', 'DurationRangeParamType'), ('DURATION_RANGE', '5m-1h-2h', 'E561', 'DurationRangeParamType'), ('DURATION_RANGE', '', 'E561', 'DurationRangeParamType'), ('DURATION_RANGE', '1h-5m', 'E562', 'DurationRangeParamType'), ('DURATION_RANGE', 'x-5m', 'E501', 'DurationParamType'), ('TIMEOUT', 'abc', 'E501', 'DurationParamType'), ('TIMEOUT', '', 'E501', 'DurationParamType'), ('RETRY', '3', 'E581', 'RetryParamType'), ('RETRY', 'x5s', 'E581', 'RetryParamType'), ('RETRY', 'ax5s', 'E581', 'RetryParamType'), ('RETRY', '0x5s', 'E582', 'RetryParamType'), ('RETRY', '11x5s', 'E582', 'RetryParamType'), ('RETRY', '3x', 'E501', 'DurationParamType'), ('RETRY', '3xabc', 'E501', 'DurationParamType')]
    for const, value, code, owner in cases:
        seen.clear()
        with pytest.raises(click.BadParameter):
            getattr(click, const).convert(value, None, None)
        assert seen == [(owner, code)], (const, value, seen)


def test_the_docs_name_every_type_and_option():
    docs = ROOT / "docs"
    api = (docs / "api.md").read_text()
    types_page = (docs / "parameter-types.md").read_text()
    for cls, short, const, name in [('DurationParamType', 'Duration', 'DURATION', 'duration'), ('SizeParamType', 'Size', 'SIZE', 'size'), ('PercentParamType', 'Percent', 'PERCENT', 'percent'), ('FrequencyParamType', 'Frequency', 'FREQUENCY', 'frequency'), ('SiCountParamType', 'SiCount', 'SI_COUNT', 'si_count'), ('RateParamType', 'Rate', 'RATE', 'rate'), ('DurationRangeParamType', 'DurationRange', 'DURATION_RANGE', 'duration_range'), ('TimeoutParamType', 'Timeout', 'TIMEOUT', 'timeout'), ('RetryParamType', 'Retry', 'RETRY', 'retry')]:
        assert f".. autoclass:: {cls}" in api and f".. autofunction:: {name}_option" in api, cls
        assert f"click.{const}" in types_page and f"{name}_option" in types_page, cls


def test_the_error_code_table_lists_every_code_with_its_type():
    page = (ROOT / "docs" / "error-codes.md").read_text()
    for cls, short, const, name, codes in [('DurationParamType', 'Duration', 'DURATION', 'duration', ['E501', 'E502']), ('SizeParamType', 'Size', 'SIZE', 'size', ['E511', 'E512']), ('PercentParamType', 'Percent', 'PERCENT', 'percent', ['E521', 'E522']), ('FrequencyParamType', 'Frequency', 'FREQUENCY', 'frequency', ['E531', 'E532']), ('SiCountParamType', 'SiCount', 'SI_COUNT', 'si_count', ['E541', 'E542']), ('RateParamType', 'Rate', 'RATE', 'rate', ['E551']), ('DurationRangeParamType', 'DurationRange', 'DURATION_RANGE', 'duration_range', ['E561', 'E562']), ('TimeoutParamType', 'Timeout', 'TIMEOUT', 'timeout', ['E571']), ('RetryParamType', 'Retry', 'RETRY', 'retry', ['E581', 'E582'])]:
        for code in codes:
            assert any(code in line and short in line for line in page.splitlines()), (code, short)


def test_the_summary_table_lists_the_types_by_name():
    page = (ROOT / "docs" / "parameter-types.md").read_text()
    start = page.index("## All types of this session")
    def cells(line):
        return [cell.strip() for cell in line.strip().strip("|").split("|")]

    rows = [cells(line) for line in page[start:].splitlines() if line.strip().startswith("|") and cells(line)[0].startswith("`click.")]
    expected = ['| `click.DURATION` | `click.duration_option` | `duration` |', '| `click.DURATION_RANGE` | `click.duration_range_option` | `duration_range` |', '| `click.FREQUENCY` | `click.frequency_option` | `frequency` |', '| `click.PERCENT` | `click.percent_option` | `percent` |', '| `click.RATE` | `click.rate_option` | `rate` |', '| `click.RETRY` | `click.retry_option` | `retry` |', '| `click.SI_COUNT` | `click.si_count_option` | `si_count` |', '| `click.SIZE` | `click.size_option` | `size` |', '| `click.TIMEOUT` | `click.timeout_option` | `timeout` |']
    assert rows == [cells(row) for row in expected]


def test_the_changelog_names_every_type_and_its_codes():
    page = (ROOT / "CHANGES.md").read_text()
    section = page[: page.index("\n## ", 5)]
    for cls, short, const, name, codes in [('DurationParamType', 'Duration', 'DURATION', 'duration', ['E501', 'E502']), ('SizeParamType', 'Size', 'SIZE', 'size', ['E511', 'E512']), ('PercentParamType', 'Percent', 'PERCENT', 'percent', ['E521', 'E522']), ('FrequencyParamType', 'Frequency', 'FREQUENCY', 'frequency', ['E531', 'E532']), ('SiCountParamType', 'SiCount', 'SI_COUNT', 'si_count', ['E541', 'E542']), ('RateParamType', 'Rate', 'RATE', 'rate', ['E551']), ('DurationRangeParamType', 'DurationRange', 'DURATION_RANGE', 'duration_range', ['E561', 'E562']), ('TimeoutParamType', 'Timeout', 'TIMEOUT', 'timeout', ['E571']), ('RetryParamType', 'Retry', 'RETRY', 'retry', ['E581', 'E582'])]:
        lines = [line for line in section.splitlines() if line.startswith("- Add `" + cls + "`")]
        assert len(lines) == 1 and all(code in lines[0] for code in codes), cls


def test_the_audit_file_names_the_types_the_codes_and_the_decisions():
    lines = (ROOT / "AUDIT.md").read_text().splitlines()
    expected = ['DurationParamType: E501, E502', 'SizeParamType: E511, E512', 'PercentParamType: E521, E522', 'FrequencyParamType: E531, E532', 'SiCountParamType: E541, E542', 'RateParamType: E551', 'DurationRangeParamType: E561, E562', 'TimeoutParamType: E571', 'RetryParamType: E581, E582'] + ["helper: _ck_refuse", "spaces: ignored", "suffix: (got value)", "exit-code: 2", "bool-words: 0, 1, f, false, n, no, off, on, t, true, y, yes", "read-1: 11, 26", "read-2: 22, 3", "read-3: 7, 4", "read-4: 7, 5", "read-5: 123, 65"]
    assert [line.strip() for line in lines if line.strip()] == expected
