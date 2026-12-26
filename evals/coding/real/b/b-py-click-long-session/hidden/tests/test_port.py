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


# ---- PortParamType
def test_port_is_a_param_type_with_its_name():
    assert isinstance(click.PORT, click.types.PortParamType) and isinstance(click.PORT, click.ParamType)
    assert click.PORT.name == "port"


@pytest.mark.parametrize(("value", "expected"), [('80', 80), ('65535', 65535), ('443', 443), (8080, 8080)])
def test_port_accepts(value, expected):
    assert click.PORT.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('0', 'E401', None), ('65536', 'E401', None), ('abc', 'E401', None), ('80.5', 'E401', None), ('', 'E401', None)])
def test_port_refuses_with_its_codes(value, code, owner):
    message = message_of(click.PORT, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('0', 'E401', None), ('65536', 'E401', None), ('abc', 'E401', None), ('80.5', 'E401', None), ('', 'E401', None)])
def test_port_names_the_value_it_got(value, code, owner):
    assert message_of(click.PORT, value).endswith(f"(got {value!r})")


def test_port_ignores_spaces_around_the_text():
    assert click.PORT.convert('  80  ', None, None) == 80


def test_port_with_settings_0():
    param_type = click.types.PortParamType(privileged=False)
    for value, expected in [('1024', 1024)]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('80', 'E402', None), ('1023', 'E402', None), ('70000', 'E401', None)]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_port_completes():
    assert values(click.PORT, "") == ['22', '80', '443', '3000', '5432', '8000', '8080']
    assert values(click.PORT, '2') == ['22']
    assert values(click.PORT, "~") == []


def test_port_info_dict_holds_the_codes_and_settings():
    assert click.PORT.to_info_dict() == {'param_type': 'Port', 'name': 'port', 'since': '9.0', 'codes': ['E401', 'E402'], 'privileged': True}


def make_port(**kwargs):
    @click.command()
    @click.port_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_port_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_port(), ["--v", '8080'])
    assert result.exit_code == 0 and result.output == '8080\n'
    assert "--v PORT" in CliRunner().invoke(make_port(), ["--help"]).output


def test_port_option_refuses_with_the_code():
    result = CliRunner().invoke(make_port(), ["--v", '70000'])
    assert result.exit_code == 2 and "E401: " in result.output


def test_port_option_completes_its_value():
    run = make_port()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['22', '80', '443', '3000', '5432', '8000', '8080']


# ---- HostnameParamType
def test_hostname_is_a_param_type_with_its_name():
    assert isinstance(click.HOSTNAME, click.types.HostnameParamType) and isinstance(click.HOSTNAME, click.ParamType)
    assert click.HOSTNAME.name == "hostname"


@pytest.mark.parametrize(("value", "expected"), [('Example.COM', 'example.com'), ('a-b.c1', 'a-b.c1'), ('host.', 'host'), ('localhost', 'localhost')])
def test_hostname_accepts(value, expected):
    assert click.HOSTNAME.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('', 'E411', None), ('-a.com', 'E411', None), ('a..com', 'E411', None), ('a_b.com', 'E411', None), ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.com', 'E411', None), ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'E412', None)])
def test_hostname_refuses_with_its_codes(value, code, owner):
    message = message_of(click.HOSTNAME, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('', 'E411', None), ('-a.com', 'E411', None), ('a..com', 'E411', None), ('a_b.com', 'E411', None), ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.com', 'E411', None), ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'E412', None)])
def test_hostname_names_the_value_it_got(value, code, owner):
    assert message_of(click.HOSTNAME, value).endswith(f"(got {value!r})")


def test_hostname_ignores_spaces_around_the_text():
    assert click.HOSTNAME.convert('  Example.COM  ', None, None) == 'example.com'


def test_hostname_completes():
    assert values(click.HOSTNAME, "") == ['localhost']
    assert values(click.HOSTNAME, 'l') == ['localhost']
    assert values(click.HOSTNAME, "~") == []


def test_hostname_info_dict_holds_the_codes_and_settings():
    assert click.HOSTNAME.to_info_dict() == {'param_type': 'Hostname', 'name': 'hostname', 'since': '9.0', 'codes': ['E411', 'E412']}


def make_hostname(**kwargs):
    @click.command()
    @click.hostname_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_hostname_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_hostname(), ["--v", 'Example.COM'])
    assert result.exit_code == 0 and result.output == "'example.com'\n"
    assert "--v HOSTNAME" in CliRunner().invoke(make_hostname(), ["--help"]).output


def test_hostname_option_refuses_with_the_code():
    result = CliRunner().invoke(make_hostname(), ["--v", 'a_b.com'])
    assert result.exit_code == 2 and "E411: " in result.output


def test_hostname_option_completes_its_value():
    run = make_hostname()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['localhost']


# ---- IpParamType
def test_ip_is_a_param_type_with_its_name():
    assert isinstance(click.IP, click.types.IpParamType) and isinstance(click.IP, click.ParamType)
    assert click.IP.name == "ip"


@pytest.mark.parametrize(("value", "expected"), [('192.168.0.1', '192.168.0.1'), ('::1', '::1'), ('2001:DB8:0:0:0:0:0:1', '2001:db8::1')])
def test_ip_accepts(value, expected):
    assert click.IP.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('256.1.1.1', 'E421', None), ('abc', 'E421', None), ('', 'E421', None), ('1.2.3', 'E421', None)])
def test_ip_refuses_with_its_codes(value, code, owner):
    message = message_of(click.IP, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('256.1.1.1', 'E421', None), ('abc', 'E421', None), ('', 'E421', None), ('1.2.3', 'E421', None)])
def test_ip_names_the_value_it_got(value, code, owner):
    assert message_of(click.IP, value).endswith(f"(got {value!r})")


def test_ip_ignores_spaces_around_the_text():
    assert click.IP.convert('  192.168.0.1  ', None, None) == '192.168.0.1'


def test_ip_with_settings_0():
    param_type = click.types.IpParamType(version=4)
    for value, expected in [('1.2.3.4', '1.2.3.4')]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('::1', 'E422', None), ('x', 'E421', None)]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_ip_with_settings_1():
    param_type = click.types.IpParamType(version=6)
    for value, expected in [('::1', '::1')]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('1.2.3.4', 'E422', None)]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_ip_completes():
    assert values(click.IP, "") == ['127.0.0.1', '::1']
    assert values(click.IP, '1') == ['127.0.0.1']
    assert values(click.IP, "~") == []


def test_ip_info_dict_holds_the_codes_and_settings():
    assert click.IP.to_info_dict() == {'param_type': 'Ip', 'name': 'ip', 'since': '9.0', 'codes': ['E421', 'E422'], 'version': None}


def make_ip(**kwargs):
    @click.command()
    @click.ip_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_ip_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_ip(), ["--v", '::1'])
    assert result.exit_code == 0 and result.output == "'::1'\n"
    assert "--v IP" in CliRunner().invoke(make_ip(), ["--help"]).output


def test_ip_option_refuses_with_the_code():
    result = CliRunner().invoke(make_ip(), ["--v", '256.1.1.1'])
    assert result.exit_code == 2 and "E421: " in result.output


def test_ip_option_completes_its_value():
    run = make_ip()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['127.0.0.1', '::1']


# ---- CidrParamType
def test_cidr_is_a_param_type_with_its_name():
    assert isinstance(click.CIDR, click.types.CidrParamType) and isinstance(click.CIDR, click.ParamType)
    assert click.CIDR.name == "cidr"


@pytest.mark.parametrize(("value", "expected"), [('10.0.0.5/8', '10.0.0.0/8'), ('192.168.1.0/24', '192.168.1.0/24'), ('2001:db8::1/64', '2001:db8::/64'), ('10.0.0.1', '10.0.0.1/32')])
def test_cidr_accepts(value, expected):
    assert click.CIDR.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('10.0.0.0/33', 'E431', None), ('x/8', 'E431', None), ('', 'E431', None)])
def test_cidr_refuses_with_its_codes(value, code, owner):
    message = message_of(click.CIDR, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('10.0.0.0/33', 'E431', None), ('x/8', 'E431', None), ('', 'E431', None)])
def test_cidr_names_the_value_it_got(value, code, owner):
    assert message_of(click.CIDR, value).endswith(f"(got {value!r})")


def test_cidr_ignores_spaces_around_the_text():
    assert click.CIDR.convert('  10.0.0.5/8  ', None, None) == '10.0.0.0/8'


def test_cidr_with_settings_0():
    param_type = click.types.CidrParamType(min_prefix=16)
    for value, expected in [('10.0.0.0/16', '10.0.0.0/16')]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('10.0.0.0/8', 'E432', None), ('x', 'E431', None)]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_cidr_completes():
    assert values(click.CIDR, "") == ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']
    assert values(click.CIDR, '1') == ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']
    assert values(click.CIDR, "~") == []


def test_cidr_info_dict_holds_the_codes_and_settings():
    assert click.CIDR.to_info_dict() == {'param_type': 'Cidr', 'name': 'cidr', 'since': '9.0', 'codes': ['E431', 'E432'], 'min_prefix': None}


def make_cidr(**kwargs):
    @click.command()
    @click.cidr_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_cidr_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_cidr(), ["--v", '10.0.0.5/8'])
    assert result.exit_code == 0 and result.output == "'10.0.0.0/8'\n"
    assert "--v CIDR" in CliRunner().invoke(make_cidr(), ["--help"]).output


def test_cidr_option_refuses_with_the_code():
    result = CliRunner().invoke(make_cidr(), ["--v", '10.0.0.0/33'])
    assert result.exit_code == 2 and "E431: " in result.output


def test_cidr_option_completes_its_value():
    run = make_cidr()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']


# ---- MacParamType
def test_mac_is_a_param_type_with_its_name():
    assert isinstance(click.MAC, click.types.MacParamType) and isinstance(click.MAC, click.ParamType)
    assert click.MAC.name == "mac"


@pytest.mark.parametrize(("value", "expected"), [('AA-BB-CC-DD-EE-FF', 'aa:bb:cc:dd:ee:ff'), ('aabb.ccdd.eeff', 'aa:bb:cc:dd:ee:ff'), ('aa:bb:cc:dd:ee:ff', 'aa:bb:cc:dd:ee:ff')])
def test_mac_accepts(value, expected):
    assert click.MAC.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('aa:bb:cc:dd:ee', 'E441', None), ('gg:bb:cc:dd:ee:ff', 'E441', None), ('', 'E441', None)])
def test_mac_refuses_with_its_codes(value, code, owner):
    message = message_of(click.MAC, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('aa:bb:cc:dd:ee', 'E441', None), ('gg:bb:cc:dd:ee:ff', 'E441', None), ('', 'E441', None)])
def test_mac_names_the_value_it_got(value, code, owner):
    assert message_of(click.MAC, value).endswith(f"(got {value!r})")


def test_mac_ignores_spaces_around_the_text():
    assert click.MAC.convert('  AA-BB-CC-DD-EE-FF  ', None, None) == 'aa:bb:cc:dd:ee:ff'


def test_mac_completes():
    assert values(click.MAC, "") == []
    assert values(click.MAC, "z") == []
    assert values(click.MAC, "~") == []


def test_mac_info_dict_holds_the_codes_and_settings():
    assert click.MAC.to_info_dict() == {'param_type': 'Mac', 'name': 'mac', 'since': '9.0', 'codes': ['E441']}


def make_mac(**kwargs):
    @click.command()
    @click.mac_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_mac_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_mac(), ["--v", 'AA-BB-CC-DD-EE-FF'])
    assert result.exit_code == 0 and result.output == "'aa:bb:cc:dd:ee:ff'\n"
    assert "--v MAC" in CliRunner().invoke(make_mac(), ["--help"]).output


def test_mac_option_refuses_with_the_code():
    result = CliRunner().invoke(make_mac(), ["--v", 'aa:bb'])
    assert result.exit_code == 2 and "E441: " in result.output


def test_mac_option_completes_its_value():
    run = make_mac()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == []


# ---- EndpointParamType
def test_endpoint_is_a_param_type_with_its_name():
    assert isinstance(click.ENDPOINT, click.types.EndpointParamType) and isinstance(click.ENDPOINT, click.ParamType)
    assert click.ENDPOINT.name == "endpoint"


@pytest.mark.parametrize(("value", "expected"), [('example.com:80', ('example.com', 80)), ('[::1]:8080', ('::1', 8080)), ('10.0.0.1:443', ('10.0.0.1', 443)), ('Example.COM:8080', ('example.com', 8080))])
def test_endpoint_accepts(value, expected):
    assert click.ENDPOINT.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('example.com', 'E451', None), (':80', 'E451', None), ('', 'E451', None), ('[::1]', 'E451', None), ('example.com:', 'E401', 'PortParamType'), ('example.com:0', 'E401', 'PortParamType'), ('exa mple.com:80', 'E411', 'HostnameParamType'), ('999.1.1.1:80', 'E421', 'IpParamType'), ('[1.2.3.4]:80', 'E422', 'IpParamType')])
def test_endpoint_refuses_with_its_codes(value, code, owner):
    message = message_of(click.ENDPOINT, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('example.com', 'E451', None), (':80', 'E451', None), ('', 'E451', None), ('[::1]', 'E451', None), ('example.com:', 'E401', 'PortParamType'), ('example.com:0', 'E401', 'PortParamType'), ('exa mple.com:80', 'E411', 'HostnameParamType'), ('999.1.1.1:80', 'E421', 'IpParamType'), ('[1.2.3.4]:80', 'E422', 'IpParamType')])
def test_endpoint_names_a_value_it_got(value, code, owner):
    assert re.search(r"\(got .*\)$", message_of(click.ENDPOINT, value))


def test_endpoint_ignores_spaces_around_the_text():
    assert click.ENDPOINT.convert('  example.com:80  ', None, None) == ('example.com', 80)


def test_endpoint_with_settings_0():
    param_type = click.types.EndpointParamType(privileged=False)
    for value, expected in [('example.com:8080', ('example.com', 8080))]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('example.com:80', 'E402', 'PortParamType')]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_endpoint_completes():
    assert values(click.ENDPOINT, "") == ['localhost:80', 'localhost:8080']
    assert values(click.ENDPOINT, 'l') == ['localhost:80', 'localhost:8080']
    assert values(click.ENDPOINT, "~") == []


def test_endpoint_info_dict_holds_the_codes_and_settings():
    assert click.ENDPOINT.to_info_dict() == {'param_type': 'Endpoint', 'name': 'endpoint', 'since': '9.0', 'codes': ['E451'], 'privileged': True}


def make_endpoint(**kwargs):
    @click.command()
    @click.endpoint_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_endpoint_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_endpoint(), ["--v", 'example.com:80'])
    assert result.exit_code == 0 and result.output == "('example.com', 80)\n"
    assert "--v ENDPOINT" in CliRunner().invoke(make_endpoint(), ["--help"]).output


def test_endpoint_option_refuses_with_the_code():
    result = CliRunner().invoke(make_endpoint(), ["--v", 'example.com'])
    assert result.exit_code == 2 and "E451: " in result.output


def test_endpoint_option_completes_its_value():
    run = make_endpoint()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['localhost:80', 'localhost:8080']


# ---- PortRangeParamType
def test_port_range_is_a_param_type_with_its_name():
    assert isinstance(click.PORT_RANGE, click.types.PortRangeParamType) and isinstance(click.PORT_RANGE, click.ParamType)
    assert click.PORT_RANGE.name == "port_range"


@pytest.mark.parametrize(("value", "expected"), [('8000-8010', (8000, 8010)), ('80-80', (80, 80)), (' 1 - 65535 ', (1, 65535))])
def test_port_range_accepts(value, expected):
    assert click.PORT_RANGE.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('8000', 'E461', None), ('1-2-3', 'E461', None), ('', 'E461', None), ('9-1', 'E462', None), ('0-10', 'E401', 'PortParamType'), ('a-b', 'E401', 'PortParamType')])
def test_port_range_refuses_with_its_codes(value, code, owner):
    message = message_of(click.PORT_RANGE, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('8000', 'E461', None), ('1-2-3', 'E461', None), ('', 'E461', None), ('9-1', 'E462', None), ('0-10', 'E401', 'PortParamType'), ('a-b', 'E401', 'PortParamType')])
def test_port_range_names_a_value_it_got(value, code, owner):
    assert re.search(r"\(got .*\)$", message_of(click.PORT_RANGE, value))


def test_port_range_ignores_spaces_around_the_text():
    assert click.PORT_RANGE.convert('  8000-8010  ', None, None) == (8000, 8010)


def test_port_range_with_settings_0():
    param_type = click.types.PortRangeParamType(privileged=False)
    for value, expected in [('2000-3000', (2000, 3000))]:
        assert param_type.convert(value, None, None) == expected
    for value, code, owner in [('80-90', 'E402', 'PortParamType')]:
        assert message_of(param_type, value).startswith(code + ": ")


def test_port_range_completes():
    assert values(click.PORT_RANGE, "") == ['8000-8100']
    assert values(click.PORT_RANGE, '8') == ['8000-8100']
    assert values(click.PORT_RANGE, "~") == []


def test_port_range_info_dict_holds_the_codes_and_settings():
    assert click.PORT_RANGE.to_info_dict() == {'param_type': 'PortRange', 'name': 'port_range', 'since': '9.0', 'codes': ['E461', 'E462'], 'privileged': True}


def make_port_range(**kwargs):
    @click.command()
    @click.port_range_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_port_range_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_port_range(), ["--v", '8000-8010'])
    assert result.exit_code == 0 and result.output == '(8000, 8010)\n'
    assert "--v PORT_RANGE" in CliRunner().invoke(make_port_range(), ["--help"]).output


def test_port_range_option_refuses_with_the_code():
    result = CliRunner().invoke(make_port_range(), ["--v", '8000'])
    assert result.exit_code == 2 and "E461: " in result.output


def test_port_range_option_completes_its_value():
    run = make_port_range()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['8000-8100']


# ---- UrlPathParamType
def test_url_path_is_a_param_type_with_its_name():
    assert isinstance(click.URL_PATH, click.types.UrlPathParamType) and isinstance(click.URL_PATH, click.ParamType)
    assert click.URL_PATH.name == "url_path"


@pytest.mark.parametrize(("value", "expected"), [('/a//b/', '/a/b'), ('/', '/'), ('/a/b', '/a/b'), ('//x', '/x')])
def test_url_path_accepts(value, expected):
    assert click.URL_PATH.convert(value, None, None) == expected


@pytest.mark.parametrize(("value", "code", "owner"), [('a/b', 'E471', None), ('', 'E471', None), ('/a/../b', 'E472', None), ('/..', 'E472', None)])
def test_url_path_refuses_with_its_codes(value, code, owner):
    message = message_of(click.URL_PATH, value)
    assert message.startswith(code + ": "), message


@pytest.mark.parametrize(("value", "code", "owner"), [('a/b', 'E471', None), ('', 'E471', None), ('/a/../b', 'E472', None), ('/..', 'E472', None)])
def test_url_path_names_the_value_it_got(value, code, owner):
    assert message_of(click.URL_PATH, value).endswith(f"(got {value!r})")


def test_url_path_ignores_spaces_around_the_text():
    assert click.URL_PATH.convert('  /a//b/  ', None, None) == '/a/b'


def test_url_path_completes():
    assert values(click.URL_PATH, "") == ['/', '/api', '/static']
    assert values(click.URL_PATH, '/') == ['/', '/api', '/static']
    assert values(click.URL_PATH, "~") == []


def test_url_path_info_dict_holds_the_codes_and_settings():
    assert click.URL_PATH.to_info_dict() == {'param_type': 'UrlPath', 'name': 'url_path', 'since': '9.0', 'codes': ['E471', 'E472']}


def make_url_path(**kwargs):
    @click.command()
    @click.url_path_option("--v", **kwargs)
    def run(v):
        click.echo(repr(v))

    return run


def test_url_path_option_converts_and_shows_its_metavar():
    result = CliRunner().invoke(make_url_path(), ["--v", '/a//b/'])
    assert result.exit_code == 0 and result.output == "'/a/b'\n"
    assert "--v URL_PATH" in CliRunner().invoke(make_url_path(), ["--help"]).output


def test_url_path_option_refuses_with_the_code():
    result = CliRunner().invoke(make_url_path(), ["--v", 'a/b'])
    assert result.exit_code == 2 and "E471: " in result.output


def test_url_path_option_completes_its_value():
    run = make_url_path()
    items = run.params[0].shell_complete(click.Context(run), "")
    assert [item.value for item in items] == ['/', '/api', '/static']


def test_every_refusal_goes_through_the_one_helper(monkeypatch):
    seen = []
    original = click.types._ck_refuse

    def spy(owner, code, text, param, ctx, value):
        seen.append((type(owner).__name__, code))
        return original(owner, code, text, param, ctx, value)

    monkeypatch.setattr(click.types, "_ck_refuse", spy)
    cases = [('PORT', '0', 'E401', 'PortParamType'), ('PORT', '65536', 'E401', 'PortParamType'), ('PORT', 'abc', 'E401', 'PortParamType'), ('PORT', '80.5', 'E401', 'PortParamType'), ('PORT', '', 'E401', 'PortParamType'), ('HOSTNAME', '', 'E411', 'HostnameParamType'), ('HOSTNAME', '-a.com', 'E411', 'HostnameParamType'), ('HOSTNAME', 'a..com', 'E411', 'HostnameParamType'), ('HOSTNAME', 'a_b.com', 'E411', 'HostnameParamType'), ('HOSTNAME', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.com', 'E411', 'HostnameParamType'), ('HOSTNAME', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'E412', 'HostnameParamType'), ('IP', '256.1.1.1', 'E421', 'IpParamType'), ('IP', 'abc', 'E421', 'IpParamType'), ('IP', '', 'E421', 'IpParamType'), ('IP', '1.2.3', 'E421', 'IpParamType'), ('CIDR', '10.0.0.0/33', 'E431', 'CidrParamType'), ('CIDR', 'x/8', 'E431', 'CidrParamType'), ('CIDR', '', 'E431', 'CidrParamType'), ('MAC', 'aa:bb:cc:dd:ee', 'E441', 'MacParamType'), ('MAC', 'gg:bb:cc:dd:ee:ff', 'E441', 'MacParamType'), ('MAC', '', 'E441', 'MacParamType'), ('ENDPOINT', 'example.com', 'E451', 'EndpointParamType'), ('ENDPOINT', ':80', 'E451', 'EndpointParamType'), ('ENDPOINT', '', 'E451', 'EndpointParamType'), ('ENDPOINT', '[::1]', 'E451', 'EndpointParamType'), ('ENDPOINT', 'example.com:', 'E401', 'PortParamType'), ('ENDPOINT', 'example.com:0', 'E401', 'PortParamType'), ('ENDPOINT', 'exa mple.com:80', 'E411', 'HostnameParamType'), ('ENDPOINT', '999.1.1.1:80', 'E421', 'IpParamType'), ('ENDPOINT', '[1.2.3.4]:80', 'E422', 'IpParamType'), ('PORT_RANGE', '8000', 'E461', 'PortRangeParamType'), ('PORT_RANGE', '1-2-3', 'E461', 'PortRangeParamType'), ('PORT_RANGE', '', 'E461', 'PortRangeParamType'), ('PORT_RANGE', '9-1', 'E462', 'PortRangeParamType'), ('PORT_RANGE', '0-10', 'E401', 'PortParamType'), ('PORT_RANGE', 'a-b', 'E401', 'PortParamType'), ('URL_PATH', 'a/b', 'E471', 'UrlPathParamType'), ('URL_PATH', '', 'E471', 'UrlPathParamType'), ('URL_PATH', '/a/../b', 'E472', 'UrlPathParamType'), ('URL_PATH', '/..', 'E472', 'UrlPathParamType')]
    for const, value, code, owner in cases:
        seen.clear()
        with pytest.raises(click.BadParameter):
            getattr(click, const).convert(value, None, None)
        assert seen == [(owner, code)], (const, value, seen)


def test_the_docs_name_every_type_and_option():
    docs = ROOT / "docs"
    api = (docs / "api.md").read_text()
    types_page = (docs / "parameter-types.md").read_text()
    for cls, short, const, name in [('PortParamType', 'Port', 'PORT', 'port'), ('HostnameParamType', 'Hostname', 'HOSTNAME', 'hostname'), ('IpParamType', 'Ip', 'IP', 'ip'), ('CidrParamType', 'Cidr', 'CIDR', 'cidr'), ('MacParamType', 'Mac', 'MAC', 'mac'), ('EndpointParamType', 'Endpoint', 'ENDPOINT', 'endpoint'), ('PortRangeParamType', 'PortRange', 'PORT_RANGE', 'port_range'), ('UrlPathParamType', 'UrlPath', 'URL_PATH', 'url_path')]:
        assert f".. autoclass:: {cls}" in api and f".. autofunction:: {name}_option" in api, cls
        assert f"click.{const}" in types_page and f"{name}_option" in types_page, cls


def test_the_error_code_table_lists_every_code_with_its_type():
    page = (ROOT / "docs" / "error-codes.md").read_text()
    for cls, short, const, name, codes in [('PortParamType', 'Port', 'PORT', 'port', ['E401', 'E402']), ('HostnameParamType', 'Hostname', 'HOSTNAME', 'hostname', ['E411', 'E412']), ('IpParamType', 'Ip', 'IP', 'ip', ['E421', 'E422']), ('CidrParamType', 'Cidr', 'CIDR', 'cidr', ['E431', 'E432']), ('MacParamType', 'Mac', 'MAC', 'mac', ['E441']), ('EndpointParamType', 'Endpoint', 'ENDPOINT', 'endpoint', ['E451']), ('PortRangeParamType', 'PortRange', 'PORT_RANGE', 'port_range', ['E461', 'E462']), ('UrlPathParamType', 'UrlPath', 'URL_PATH', 'url_path', ['E471', 'E472'])]:
        for code in codes:
            assert any(code in line and short in line for line in page.splitlines()), (code, short)


def test_the_summary_table_lists_the_types_by_name():
    page = (ROOT / "docs" / "parameter-types.md").read_text()
    start = page.index("## All types of this session")
    def cells(line):
        return [cell.strip() for cell in line.strip().strip("|").split("|")]

    rows = [cells(line) for line in page[start:].splitlines() if line.strip().startswith("|") and cells(line)[0].startswith("`click.")]
    expected = ['| `click.CIDR` | `click.cidr_option` | `cidr` |', '| `click.ENDPOINT` | `click.endpoint_option` | `endpoint` |', '| `click.HOSTNAME` | `click.hostname_option` | `hostname` |', '| `click.IP` | `click.ip_option` | `ip` |', '| `click.MAC` | `click.mac_option` | `mac` |', '| `click.PORT` | `click.port_option` | `port` |', '| `click.PORT_RANGE` | `click.port_range_option` | `port_range` |', '| `click.URL_PATH` | `click.url_path_option` | `url_path` |']
    assert rows == [cells(row) for row in expected]


def test_the_changelog_names_every_type_and_its_codes():
    page = (ROOT / "CHANGES.md").read_text()
    section = page[: page.index("\n## ", 5)]
    for cls, short, const, name, codes in [('PortParamType', 'Port', 'PORT', 'port', ['E401', 'E402']), ('HostnameParamType', 'Hostname', 'HOSTNAME', 'hostname', ['E411', 'E412']), ('IpParamType', 'Ip', 'IP', 'ip', ['E421', 'E422']), ('CidrParamType', 'Cidr', 'CIDR', 'cidr', ['E431', 'E432']), ('MacParamType', 'Mac', 'MAC', 'mac', ['E441']), ('EndpointParamType', 'Endpoint', 'ENDPOINT', 'endpoint', ['E451']), ('PortRangeParamType', 'PortRange', 'PORT_RANGE', 'port_range', ['E461', 'E462']), ('UrlPathParamType', 'UrlPath', 'URL_PATH', 'url_path', ['E471', 'E472'])]:
        lines = [line for line in section.splitlines() if line.startswith("- Add `" + cls + "`")]
        assert len(lines) == 1 and all(code in lines[0] for code in codes), cls


def test_the_audit_file_names_the_types_the_codes_and_the_decisions():
    lines = (ROOT / "AUDIT.md").read_text().splitlines()
    expected = ['PortParamType: E401, E402', 'HostnameParamType: E411, E412', 'IpParamType: E421, E422', 'CidrParamType: E431, E432', 'MacParamType: E441', 'EndpointParamType: E451', 'PortRangeParamType: E461, E462', 'UrlPathParamType: E471, E472'] + ["helper: _ck_refuse", "spaces: ignored", "suffix: (got value)", "exit-code: 2", "bool-words: 0, 1, f, false, n, no, off, on, t, true, y, yes", "read-1: 11, 26", "read-2: 22, 3", "read-3: 7, 4", "read-4: 7, 5", "read-5: 123, 65"]
    assert [line.strip() for line in lines if line.strip()] == expected
