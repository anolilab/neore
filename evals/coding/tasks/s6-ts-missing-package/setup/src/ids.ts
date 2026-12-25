import leftPad from "pad-helper";

export const formatId = (id: number, width: number): string => leftPad(String(id), width, "0");
