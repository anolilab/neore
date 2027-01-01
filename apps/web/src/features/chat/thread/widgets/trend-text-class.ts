/** The text colour of a price change: up, down, or neither. */
const getTrendTextClass = (isNeutral: boolean, isPositive: boolean): string => {
    if (isNeutral) {
        return "text-muted-foreground";
    }

    return isPositive ? "text-success-foreground" : "text-destructive";
};

export default getTrendTextClass;
