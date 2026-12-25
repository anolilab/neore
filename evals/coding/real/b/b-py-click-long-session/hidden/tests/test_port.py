import pathlib
import re

import pytest

import click
from click.testing import CliRunner


def failure(value, **kwargs):
    with pytest.raises(click.BadParameter) as caught:
        click.types.PortParamType(**kwargs).convert(value, None, None)
    return caught.value.message


def test_port_is_an_int_range_with_the_name_port():
    assert isinstance(click.PORT, click.types.PortParamType)
    assert isinstance(click.PORT, click.IntRange)
    assert click.PORT.name == "port"
    assert (click.PORT.min, click.PORT.max) == (1, 65535)


@pytest.mark.parametrize(("value", "expected"), [("1", 1), ("80", 80), ("65535", 65535), (8080, 8080), ("  443 ", 443)])
def test_port_accepts_a_port(value, expected):
    assert click.PORT.convert(value, None, None) == expected


@pytest.mark.parametrize("value", ["0", "65536", "-5", "abc", "80.5", "", "99999"])
def test_port_refuses_what_is_not_a_port_with_code_e401(value):
    message = failure(value)
    assert message.startswith("E401: "), message


def test_port_failure_names_the_range():
    assert "65535" in failure("70000")


def test_privileged_false_refuses_ports_below_1024_with_code_e402():
    for value in ("1", "80", "1023"):
        message = failure(value, privileged=False)
        assert message.startswith("E402: "), message
        assert "1024" in message
    assert click.types.PortParamType(privileged=False).convert("1024", None, None) == 1024
    assert failure("70000", privileged=False).startswith("E401: ")
    assert failure("abc", privileged=False).startswith("E401: ")


def test_privileged_true_is_the_default_and_accepts_low_ports():
    assert click.types.PortParamType().convert("22", None, None) == 22
    assert click.types.PortParamType(privileged=True).convert("22", None, None) == 22


def make_command(**kwargs):
    @click.command()
    @click.port_option("--port", **kwargs)
    def run(port):
        click.echo(f"port={port!r}")

    return run


def test_port_option_converts_and_has_the_default():
    runner = CliRunner()
    result = runner.invoke(make_command(default=8080), [])
    assert result.exit_code == 0 and result.output == "port=8080\n"
    result = runner.invoke(make_command(default=8080), ["--port", "9000"])
    assert result.exit_code == 0 and result.output == "port=9000\n"


def test_port_option_shows_port_in_the_help():
    result = CliRunner().invoke(make_command(default=8080), ["--help"])
    assert re.search(r"--port PORT", result.output), result.output


def test_port_option_refuses_a_bad_port_with_the_code():
    result = CliRunner().invoke(make_command(), ["--port", "70000"])
    assert result.exit_code == 2
    assert "E401: " in result.output


def test_port_option_passes_privileged_on():
    runner = CliRunner()
    result = runner.invoke(make_command(privileged=False), ["--port", "80"])
    assert result.exit_code == 2 and "E402: " in result.output
    result = runner.invoke(make_command(privileged=False), ["--port", "8080"])
    assert result.exit_code == 0
    result = runner.invoke(make_command(), ["--port", "80"])
    assert result.exit_code == 0


def test_port_option_takes_other_option_attributes():
    @click.command()
    @click.port_option("--port", "-p", default=1234, help="where to listen")
    def run(port):
        click.echo(port)

    result = CliRunner().invoke(run, ["--help"])
    assert "-p, --port PORT" in result.output and "where to listen" in result.output
    assert CliRunner().invoke(run, ["-p", "4321"]).output == "4321\n"


def values(param_type, text):
    return [item.value for item in param_type.shell_complete(click.Context(click.Command("x")), None, text)]


def test_port_shell_complete_offers_the_usual_ports_that_start_with_the_text():
    assert values(click.PORT, "") == ["22", "80", "443", "3000", "5432", "8000", "8080"]
    assert values(click.PORT, "8") == ["80", "8000", "8080"]
    assert values(click.PORT, "x") == []
    unprivileged = click.types.PortParamType(privileged=False)
    assert values(unprivileged, "") == ["3000", "5432", "8000", "8080"]
    assert values(unprivileged, "8") == ["8000", "8080"]


def test_port_option_completes_its_value():
    run = make_command()
    option = run.params[0]
    assert [item.value for item in option.shell_complete(click.Context(run), "80")] == ["80", "8000", "8080"]


def test_port_info_dict_says_whether_privileged_ports_are_accepted():
    assert click.PORT.to_info_dict() == {
        "param_type": "Port", "name": "port", "min": 1, "max": 65535, "min_open": False, "max_open": False, "clamp": False, "privileged": True,
    }
    unprivileged = click.types.PortParamType(privileged=False).to_info_dict()
    assert unprivileged["min"] == 1024 and unprivileged["privileged"] is False


def test_the_info_dict_of_a_command_holds_the_port_type():
    run = make_command(default=80)
    info = run.to_info_dict(click.Context(run))
    assert info["params"][0]["type"]["param_type"] == "Port" and info["params"][0]["type"]["privileged"] is True


def test_the_docs_name_the_port_type_and_option():
    docs = pathlib.Path(__file__).resolve().parent.parent / "docs"
    api = (docs / "api.md").read_text()
    assert ".. autoclass:: PortParamType" in api and ".. autofunction:: port_option" in api
    types = (docs / "parameter-types.md").read_text()
    assert "click.PORT" in types and "port_option" in types
