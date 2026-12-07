/**
 * The React 18.3 cell: alias `react` and `react-dom` (and their entry points) to the locked
 * `react-18` / `react-dom-18` packages before any test module loads, then register the DOM.
 * `react` is aliased before `react-dom-18` is loaded, so its own `require("react")` gets 18.3 too.
 */
import { mock } from "bun:test";

const react = require("react-18");
mock.module("react", () => react);
mock.module("react/jsx-runtime", () => require("react-18/jsx-runtime"));
mock.module("react/jsx-dev-runtime", () => require("react-18/jsx-dev-runtime"));
const reactDom = require("react-dom-18");
mock.module("react-dom", () => reactDom);
mock.module("react-dom/client", () => require("react-dom-18/client"));
mock.module("react-dom/server", () => require("react-dom-18/server"));

await import("../tests/setup-dom.js");
