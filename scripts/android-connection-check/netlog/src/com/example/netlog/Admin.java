package com.example.netlog;

import android.app.admin.ConnectEvent;
import android.app.admin.DeviceAdminReceiver;
import android.app.admin.DevicePolicyManager;
import android.app.admin.DnsEvent;
import android.app.admin.NetworkEvent;
import android.content.Context;
import android.content.Intent;
import java.io.File;
import java.io.FileWriter;
import java.io.IOException;
import java.net.InetAddress;
import java.util.List;

/**
 * Writes each batch of Android's network log, which names the package behind every DNS lookup and
 * TCP connect, to files/network.jsonl, one JSON object a line.
 */
public final class Admin extends DeviceAdminReceiver {
  static synchronized void append(Context context, String lines) {
    try (FileWriter out = new FileWriter(new File(context.getFilesDir(), "network.jsonl"), true)) {
      out.write(lines);
    } catch (IOException error) {
      throw new RuntimeException(error);
    }
  }

  @Override
  public void onNetworkLogsAvailable(Context context, Intent intent, long batchToken, int count) {
    DevicePolicyManager policy = context.getSystemService(DevicePolicyManager.class);
    List<NetworkEvent> events = policy.retrieveNetworkLogs(getWho(context), batchToken);
    StringBuilder lines = new StringBuilder();
    if (events != null) {
      for (NetworkEvent event : events) lines.append(toJson(event)).append('\n');
    }
    lines.append("{\"type\":\"batch\",\"events\":").append(events == null ? -1 : events.size());
    lines.append("}\n");
    append(context, lines.toString());
  }

  static String quote(String text) {
    if (text == null) return "null";
    StringBuilder quoted = new StringBuilder("\"");
    for (char c : text.toCharArray()) {
      if (c == '"' || c == '\\') quoted.append('\\').append(c);
      else if (c < 0x20) quoted.append(String.format("\\u%04x", (int) c));
      else quoted.append(c);
    }
    return quoted.append('"').toString();
  }

  private static String toJson(NetworkEvent event) {
    String common =
        "\"package\":" + quote(event.getPackageName()) + ",\"time\":" + event.getTimestamp();
    if (event instanceof DnsEvent) {
      DnsEvent dns = (DnsEvent) event;
      StringBuilder addresses = new StringBuilder();
      for (InetAddress address : dns.getInetAddresses()) {
        if (addresses.length() > 0) addresses.append(',');
        addresses.append(quote(address.getHostAddress()));
      }
      return "{\"type\":\"dns\","
          + common
          + ",\"host\":"
          + quote(dns.getHostname())
          + ",\"addresses\":["
          + addresses
          + "]}";
    }
    if (event instanceof ConnectEvent) {
      ConnectEvent connect = (ConnectEvent) event;
      return "{\"type\":\"connect\","
          + common
          + ",\"address\":"
          + quote(connect.getInetAddress().getHostAddress())
          + ",\"port\":"
          + connect.getPort()
          + "}";
    }
    return "{\"type\":\"other\"," + common + "}";
  }
}
