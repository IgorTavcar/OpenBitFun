import { mountNativeLab } from "./mountNativeLab";

void mountNativeLab().catch(error => {
  const failure = document.getElementById("status") ?? document.getElementById("root");
  if (failure) {
    failure.hidden = false;
    failure.setAttribute("role", "alert");
    failure.textContent = String(error);
  }
});
