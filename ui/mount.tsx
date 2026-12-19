import "@mantine/core/styles.css";
import { MantineProvider } from "@mantine/core";
import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

export function mount(app: ReactNode) {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <MantineProvider defaultColorScheme="auto">{app}</MantineProvider>
    </StrictMode>,
  );
}
