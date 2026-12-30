"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import { formatDate, formatFixed } from "@neore/ui/utils/locale-format";
import { DropIcon, EyeIcon, WindIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { memo } from "react";

export interface WeatherData {
    airQuality?: {
        aqi: number;
        aqiDescription: string;
        components: {
            co: number;
            no2: number;
            o3: number;
            pm2_5: number;
            pm10: number;
        };
    };
    current: {
        cloudiness: number;
        feelsLike: number;
        humidity: number;
        pressure: number;
        sunrise: string;
        sunset: string;
        temperature: number;
        visibility: number;
        weather: {
            description: string;
            icon: string;
            main: string;
        };
        windDirection: number;
        windSpeed: number;
    };
    forecast?: {
        datetime: string;
        feelsLike: number;
        humidity: number;
        precipitationProbability: number;
        temperature: number;
        weather: {
            description: string;
            main: string;
        };
    }[];
    location: {
        coordinates: { lat: number; lon: number };
        country: string;
        name: string;
        state?: string;
    };
    units: "metric" | "imperial";
}

const AQI_COLORS: Record<number, { bg: string; text: string }> = {
    1: { bg: "bg-success/10", text: "text-success-foreground" },
    2: { bg: "bg-warning/10", text: "text-warning-foreground" },
    3: { bg: "bg-warning/10", text: "text-warning-foreground" },
    4: { bg: "bg-destructive/10", text: "text-destructive" },
    5: { bg: "bg-destructive/10", text: "text-destructive" },
};

const formatDay = (datetime: string, locale: string): string => {
    const date = new Date(datetime);

    return Number.isNaN(date.getTime()) ? "" : formatDate(date, locale, { weekday: "short" });
};

const getDailyForecast = (
    forecast: WeatherData["forecast"],
    locale: string,
): {
    day: string;
    dayKey: string;
    precipitationProbability: number;
    temperature: number;
    weather: { description: string; main: string };
}[] => {
    if (!forecast || forecast.length === 0) {
        return [];
    }

    // Group by day and pick one entry per day (midday preferred)
    const byDay = new Map<string, (typeof forecast)[number]>();

    for (const entry of forecast) {
        const dayKey = entry.datetime.split("T", 1)[0] ?? entry.datetime.slice(0, 10);
        const existing = byDay.get(dayKey);

        if (existing) {
            // Prefer entries closer to midday (12:00)
            const existingHour = new Date(existing.datetime).getHours();
            const newHour = new Date(entry.datetime).getHours();

            if (Math.abs(newHour - 12) < Math.abs(existingHour - 12)) {
                byDay.set(dayKey, entry);
            }
        } else {
            byDay.set(dayKey, entry);
        }
    }

    return [...byDay].slice(0, 5).map(([dayKey, entry]) => {
        return {
            day: formatDay(entry.datetime, locale),
            dayKey,
            precipitationProbability: entry.precipitationProbability,
            temperature: Math.round(entry.temperature),
            weather: entry.weather,
        };
    });
};

interface WeatherWidgetProps {
    output: WeatherData;
}

const WeatherWidget: FC<WeatherWidgetProps> = memo(({ output }) => {
    const { i18n } = useLingui();
    const { airQuality, current, forecast, location, units } = output;
    const temporaryUnit = units === "metric" ? "°C" : "°F";
    const speedUnit = units === "metric" ? "m/s" : "mph";
    const dailyForecast = getDailyForecast(forecast, i18n.locale);
    const feelsLike = Math.round(current.feelsLike);

    return (
        <div className="my-2 w-full max-w-sm overflow-hidden rounded-xl border">
            {/* Header: Location + current temp */}
            <div className="flex items-start justify-between p-4 pb-2">
                <div className="min-w-0 flex-1">
                    <h3 className="truncate text-sm font-semibold">
                        {location.name}
                        {location.state ? `, ${location.state}` : ""}
                    </h3>
                    <p className="text-muted-foreground text-xs capitalize">{current.weather.description}</p>
                </div>
                <img
                    alt={current.weather.description}
                    className="size-12 shrink-0"
                    onError={(e) => {
                        (e.target as HTMLImageElement).style.display = "none";
                    }}
                    src={`https://openweathermap.org/img/wn/${encodeURIComponent(current.weather.icon)}@2x.png`}
                />
            </div>

            {/* Temperature */}
            <div className="px-4 pb-3">
                <div className="flex items-baseline gap-2">
                    <span className="text-3xl font-bold tabular-nums">
                        {Math.round(current.temperature)}
                        {temporaryUnit}
                    </span>
                    <span className="text-muted-foreground text-sm">
                        <Trans>
                            Feels like {feelsLike}
                            {temporaryUnit}
                        </Trans>
                    </span>
                </div>
            </div>

            {/* Stats row */}
            <div className="flex items-center gap-4 border-t px-4 py-2.5 text-xs">
                <span className="flex items-center gap-1">
                    <DropIcon aria-hidden="true" className="text-muted-foreground size-3.5" />
                    {current.humidity}%
                </span>
                <span className="flex items-center gap-1">
                    <WindIcon aria-hidden="true" className="text-muted-foreground size-3.5" />
                    {current.windSpeed} {speedUnit}
                </span>
                <span className="flex items-center gap-1">
                    <EyeIcon aria-hidden="true" className="text-muted-foreground size-3.5" />
                    {units === "imperial"
                        ? `${formatFixed(current.visibility / 1609.344, i18n.locale, 1)} mi`
                        : `${formatFixed(current.visibility / 1000, i18n.locale, 1)} km`}
                </span>
                {airQuality && (
                    <span
                        className={cn(
                            "rounded-full px-1.5 py-0.5 text-xs font-medium",
                            AQI_COLORS[airQuality.aqi]?.bg ?? "bg-muted",
                            AQI_COLORS[airQuality.aqi]?.text ?? "text-muted-foreground",
                        )}
                    >
                        AQI: {airQuality.aqiDescription}
                    </span>
                )}
            </div>

            {/* 5-day forecast */}
            {dailyForecast.length > 0 && (
                <div className="flex gap-1 overflow-x-auto border-t px-3 py-2.5">
                    {dailyForecast.map((day) => (
                        <div className="flex min-w-14 flex-1 flex-col items-center gap-0.5 rounded-md px-1.5 py-1" key={day.dayKey}>
                            <span className="text-muted-foreground text-xs font-medium">{day.day}</span>
                            <span className="text-xs font-semibold tabular-nums">
                                {day.temperature}
                                {temporaryUnit}
                            </span>
                            {day.precipitationProbability > 0 && (
                                <span className="text-muted-foreground text-xs">
                                    {Math.round(day.precipitationProbability > 1 ? day.precipitationProbability : day.precipitationProbability * 100)}%
                                </span>
                            )}
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
});

WeatherWidget.displayName = "WeatherWidget";

export default WeatherWidget;
