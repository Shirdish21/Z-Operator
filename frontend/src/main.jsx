import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.jsx";
import BrowserTestPanel from "./components/BrowserTestPanel.jsx";
import ErrorBoundary from "./components/ErrorBoundary.jsx";
import "./index.css";

const isBrowserTestRoute = window.location.pathname === "/browser-test";

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <ErrorBoundary>
      {isBrowserTestRoute ? <BrowserTestPanel /> : <App />}
    </ErrorBoundary>
  </React.StrictMode>
);
