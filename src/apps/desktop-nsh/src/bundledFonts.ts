import sarasaUi from "../assets/fonts/sarasa-ui/SarasaUiSC-Regular.woff2";
import "../assets/fonts/sarasa-ui/SarasaUiSC-SemiBold.woff2";
import "../assets/fonts/sarasa-ui/SarasaUiSC-Bold.woff2";
import "../assets/fonts/fira-code/FiraCode-Regular.woff2";
import "../assets/fonts/fira-code/FiraCode-Medium.woff2";
import "../assets/fonts/fira-code/FiraCode-SemiBold.woff2";
import { installBundledUiFonts } from "../../../nsh-ui/src/theme";

installBundledUiFonts({ sans: sarasaUi });
