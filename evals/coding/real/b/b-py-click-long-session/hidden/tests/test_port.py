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
