import "@fontsource/geist-sans/400.css";
import "@fontsource/geist-sans/500.css";
import "@fontsource/geist-sans/600.css";
import "@fontsource/geist-sans/700.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "@fontsource/noto-sans-armenian/400.css";
import "@fontsource/noto-sans-armenian/700.css";
import "@fontsource/noto-sans-georgian/400.css";
import "@fontsource/noto-sans-georgian/700.css";
import "./ui/styles/tokens.css";
import "./ui/styles/layout.css";
import "./ui/styles/components.css";
import { mountWorkbenchApp } from "./ui/app";

if (typeof document !== "undefined" && "fonts" in document) {
  void Promise.allSettled([
    document.fonts.load('normal 400 12pt "Noto Sans Armenian"', "Տիրոջ հավատացյալների"),
    document.fonts.load('normal 400 12pt "Noto Sans Georgian"', "უკანასკნელ დღეებში"),
  ]);
}

const root = document.querySelector<HTMLElement>("#app");
if (root) {
  void mountWorkbenchApp(root);
}
