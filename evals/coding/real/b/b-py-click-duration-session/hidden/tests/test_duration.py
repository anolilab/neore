import re

import pytest

import click
from click.testing import CliRunner


def failure(value, **kwargs):
    with pytest.raises(click.BadParameter) as caught:
        click.types.DurationParamType(**kwargs).convert(value, None, None)
    return caught.value.message


def test_duration_is_a_param_type_with_the_name_duration():
    assert isinstance(click.DURATION, click.types.DurationParamType)
    assert isinstance(click.DURATION, click.ParamType)
    assert click.DURATION.name == "duration"


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("45s", 45),
        ("10m", 600),
        ("2h", 7200),
        ("1d", 86400),
        ("1h30m", 5400),
        ("30m1h", 5400),
        ("1d12h5s", 129605),
        ("90", 90),
        ("0", 0),
        ("0s", 0),
        ("  5m  ", 300),
        (90, 90),
        (0, 0),
    ],
)
def test_duration_accepts(value, expected):
    result = click.DURATION.convert(value, None, None)
    assert result == expected and isinstance(result, int)


@pytest.mark.parametrize("value", ["", "   ", "abc", "5m5m", "3w", "1.5h", "-5s", "h", "5 m", "1h-30m", "s5", -5, "1e3"])
def test_duration_refuses_with_code_e501(value):
    message = failure(value)
    assert message.startswith("E501: "), message


def test_duration_failure_names_the_units():
    message = failure("3w")
    assert all(unit in message for unit in ("s", "m", "h", "d"))


def test_max_refuses_a_longer_duration_with_code_e502():
    for value in ("121m", "7201", "1d", 7201):
        message = failure(value, max=7200)
        assert message.startswith("E502: "), message
        assert "7200" in message
    assert click.types.DurationParamType(max=7200).convert("2h", None, None) == 7200
    assert click.types.DurationParamType(max=7200).convert("119m", None, None) == 7140
    assert failure("3w", max=7200).startswith("E501: ")
    assert failure("-5s", max=7200).startswith("E501: ")


def test_no_max_is_the_default():
    assert click.types.DurationParamType().convert("30d", None, None) == 2592000
    assert click.types.DurationParamType(max=None).convert("30d", None, None) == 2592000


def make_command(**kwargs):
    @click.command()
    @click.duration_option("--wait", **kwargs)
    def run(wait):
        click.echo(f"wait={wait!r}")

    return run


def test_duration_option_converts_and_has_the_default():
    runner = CliRunner()
    result = runner.invoke(make_command(default=30), [])
    assert result.exit_code == 0 and result.output == "wait=30\n"
    result = runner.invoke(make_command(default="30s"), [])
    assert result.exit_code == 0 and result.output == "wait=30\n"
    result = runner.invoke(make_command(default=30), ["--wait", "2m"])
    assert result.exit_code == 0 and result.output == "wait=120\n"


def test_duration_option_shows_duration_in_the_help_and_the_default_only_when_given():
    with_default = CliRunner().invoke(make_command(default=30), ["--help"])
    assert re.search(r"--wait DURATION", with_default.output), with_default.output
    assert "30" in with_default.output
    without = CliRunner().invoke(make_command(), ["--help"])
    assert re.search(r"--wait DURATION", without.output)
    assert "default" not in without.output.lower()


def test_duration_option_refuses_a_bad_duration_with_the_code():
    result = CliRunner().invoke(make_command(), ["--wait", "3w"])
    assert result.exit_code == 2
    assert "E501: " in result.output


def test_duration_option_passes_max_on():
    runner = CliRunner()
    result = runner.invoke(make_command(max=60), ["--wait", "2m"])
    assert result.exit_code == 2 and "E502: " in result.output
    result = runner.invoke(make_command(max=60), ["--wait", "45s"])
    assert result.exit_code == 0
    assert runner.invoke(make_command(), ["--wait", "30d"]).exit_code == 0


def test_duration_option_takes_other_option_attributes():
    @click.command()
    @click.duration_option("--wait", "-w", default=10, help="how long to wait")
    def run(wait):
        click.echo(wait)

    result = CliRunner().invoke(run, ["--help"])
    assert "-w, --wait DURATION" in result.output and "how long to wait" in result.output
    assert CliRunner().invoke(run, ["-w", "1m"]).output == "60\n"
