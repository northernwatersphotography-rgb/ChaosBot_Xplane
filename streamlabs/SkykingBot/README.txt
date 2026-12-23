SkykingBot Streamlabs Chatbot Bridge

This script forwards Streamlabs Chatbot follows, tips/donations, and hosts to
SkykingBot on this computer. Twitch subscriptions, gifted subs, bits, and raids
remain handled by SkykingBot's Twitch connection, avoiding duplicate actions.

Setup:
1. Start SkykingBot and finish Twitch authorization in its dashboard.
2. Sign Streamlabs Chatbot into Twitch as SkyKingBot_. For a consistent bot
   identity, authorize this same account in the SkykingBot dashboard.
3. In Streamlabs Chatbot, open Scripts and import or reload the SkykingBot
   folder. If you did not select a Scripts folder during installation, copy
   this entire folder into Streamlabs Chatbot's Scripts folder first.
4. Enable "SkykingBot Streamlabs Bridge" in the Scripts tab.
5. Confirm the dashboard reports Streamlabs Chatbot as Connected.
6. Activate SkykingBot when X-Plane and the FlyWithLua panel are ready.

SkykingBot only listens on 127.0.0.1. No inbound firewall exception is needed;
the Streamlabs Chatbot script sends events to the local computer.
