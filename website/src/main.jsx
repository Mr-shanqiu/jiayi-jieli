import React, { useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, HashRouter, useLocation } from "react-router-dom";
import "./styles.css";
import "./styles-user.css";
import "./editorial.css";
import { App } from "./App.jsx";

const demo = import.meta.env.MODE === "demo";
const Router = demo ? HashRouter : BrowserRouter;

function ScrollReset() {
  const { pathname } = useLocation();
  useLayoutEffect(() => {
    window.scrollTo({ top: 0, behavior: "instant" });
  }, [pathname]);
  return null;
}

createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <Router>
      <ScrollReset />
      <App />
    </Router>
  </React.StrictMode>,
);
