import React from "react";
import ReactDOM from "react-dom/client";
import "xterm/css/xterm.css";
import "./components/NativeTerminal.css";
import { App } from "./App";
import { DesktopApp } from "./DesktopApp";
import { bootRoninTheme } from "./ronin-theme";
// Orden deliberado y no reordenable: tokens de Nocturne primero; styles.css después (define sus
// propios tokens por tema); el puente AL FINAL, porque tiene la misma especificidad que
// styles.css y gana el último. Ver la cabecera de theme-bridge.css antes de tocar esto.
import "./nocturne.css";
import "./styles.css";
import "./theme-bridge.css";
import "./screens.css";
import "./ronin-shell.css";
// Sección «Contrato API» del inspector (ambos temas). Va aquí y no en el componente: node:test no carga CSS.
import "./components/api-contract/api-contract.css";
// Tema EVA opcional: sólo pinta bajo html[data-ronin-theme="eva"]. Va al final para ganarle a todo lo
// anterior con la misma especificidad. Apagado = este archivo no aplica ni una regla.
import "./theme-eva.css";

bootRoninTheme();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {window.roninDesktop ? <DesktopApp /> : <App />}
  </React.StrictMode>
);
