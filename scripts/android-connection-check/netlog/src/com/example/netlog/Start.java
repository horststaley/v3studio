package com.example.netlog;

import android.app.Activity;
import android.app.admin.DevicePolicyManager;
import android.content.ComponentName;
import android.os.Bundle;
import java.net.InetAddress;

/** Turns the network log on once this app is device owner, then makes the check's canary lookup. */
public final class Start extends Activity {
  static final String CANARY = "connection-check.invalid";

  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    DevicePolicyManager policy = getSystemService(DevicePolicyManager.class);
    ComponentName admin = new ComponentName(this, Admin.class);
    policy.setNetworkLoggingEnabled(admin, true);
    boolean enabled = policy.isNetworkLoggingEnabled(admin);
    new Thread(
            () -> {
              // The log must show this lookup under this package, or it can't be trusted.
              try {
                InetAddress.getAllByName(CANARY);
              } catch (Exception expected) {
                // NXDOMAIN: only the lookup itself matters.
              }
              Admin.append(this, "{\"type\":\"started\",\"logging\":" + enabled + "}\n");
              runOnUiThread(this::finish);
            })
        .start();
  }
}
