"use client";

import * as React from "react";

/** Where a popup of a control inside an open drawer is drawn. Outside the drawer, its focus trap takes the focus back and the popup closes. `null` elsewhere. */
const DrawerLayerContext = React.createContext<HTMLElement | null>(null);

export { DrawerLayerContext };
