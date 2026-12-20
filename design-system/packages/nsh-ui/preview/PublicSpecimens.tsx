import { controlSpecimens } from "./ControlSpecimens";
import { conversationSpecimens } from "./ConversationSpecimens";
import { navigationSpecimens } from "./NavigationSpecimens";
import { overlaySpecimens } from "./OverlaySpecimens";

export const publicSpecimens = {
  ...controlSpecimens,
  ...conversationSpecimens,
  ...navigationSpecimens,
  ...overlaySpecimens,
};
