export const INSTALL_EVENT = "mx-install";

/** In the page head: the offer can come before the app's own code runs. */
export const installScript = `addEventListener("beforeinstallprompt",function(e){e.preventDefault();window.__installPrompt=e;dispatchEvent(new Event("${INSTALL_EVENT}"))});addEventListener("appinstalled",function(){window.__installPrompt=null;dispatchEvent(new Event("${INSTALL_EVENT}"))})`;
