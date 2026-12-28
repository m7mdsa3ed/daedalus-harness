package com.daedalus.rust;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

/**
 * What a server sends while nobody is looking at the thread. Android starts this without the page.
 *
 * A token that has changed is not heard of here, since Firebase says that only of its default app. The page asks for it
 * each time it opens instead.
 */
public class Messages extends FirebaseMessagingService {

    @Override
    public void onMessageReceived(RemoteMessage message) {
        if ("liveCard".equals(message.getData().get("event"))) {
            Notices.settle(this, message.getData().get("server"), message.getData().get("asks"), message.getData().get("at"));
            Notices.bar(this, message.getData().get("state"), message.getData().get("at"));
            return;
        }
        Notice notice = Notice.read(message.getData(), Notices.wanted(this));
        if (notice != null) Notices.show(this, notice);
    }
}
