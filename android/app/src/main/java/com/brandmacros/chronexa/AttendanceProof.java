package com.brandmacros.chronexa;

import android.content.Context;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import org.json.JSONArray;
import org.json.JSONObject;

// A successful server check-in remains valid for this exact account and shift.
// Store encrypts the record; no additional copy of the device token is saved.
final class AttendanceProof {
 static long revision;
 static volatile boolean invalidated;
 static final long MAX_AGE=15*60000L;
 static synchronized long current(){return revision;}
 static synchronized long begin(boolean writing){return writing?++revision:revision;}
 static synchronized void invalidate(Context context){invalidate(context,0);}
 static synchronized void invalidate(Context context,long observedAt){revision++;invalidated=true;try{
  JSONObject previous=Store.read(context,"attendance-proof");String token=Store.read(context,"account").optString("token");
  String account=token.isEmpty()?previous.optString("account"):accountKey(token);
  long latest=account.equals(previous.optString("account"))?previous.optLong("observedAt"):0;
  Store.save(context,"attendance-proof",new JSONObject().put("schema",2).put("tombstone",true).put("account",account).put("observedAt",Math.max(latest,observedAt)));
 }catch(Exception ignored){}}
 static boolean validSignal(JSONObject data,long now){try{
  JSONObject signal=data.getJSONObject("cache");JSONArray rows=data.getJSONArray("recentPunches");
  if(signal.getInt("version")!=1||!signal.getString("revision").matches("[a-f0-9]{64}")||Math.abs(now-java.time.Instant.parse(signal.getString("observedAt")).toEpochMilli())>120000||rows.length()>512)return false;
  for(int i=0;i<rows.length();i++){JSONObject row=rows.getJSONObject(i);if(row.getString("id").length()>128||java.time.Instant.parse(row.getString("checkedInAt")).toEpochMilli()>now+60000)return false;}
  return true;
 }catch(Exception ignored){return false;}}
 static synchronized boolean observe(Context context,String token,JSONObject policy,JSONObject data){try{
  if(!validSignal(data,System.currentTimeMillis()))return false;
  JSONObject proof=Store.read(context,"attendance-proof");
  long observed=java.time.Instant.parse(data.getJSONObject("cache").getString("observedAt")).toEpochMilli();
  if(accountKey(token).equals(proof.optString("account"))&&observed<=proof.optLong("observedAt"))return false;
  save(context,token,policy,data,revision);return true;
 }catch(Exception ignored){return false;}}
 static String accountKey(String token)throws Exception {
  StringBuilder key=new StringBuilder();
  for(byte value:MessageDigest.getInstance("SHA-256").digest(token.getBytes("UTF-8")))key.append(String.format("%02x",value));
  return key.toString();
 }
 static String scheduleKey(JSONObject policy)throws Exception {
  JSONObject work=policy.getJSONObject("work");
  JSONArray segments=MainActivity.attendanceSegments(policy);
  ArrayList<String> rows=new ArrayList<>();
  for(int i=0;i<segments.length();i++){JSONObject row=segments.getJSONObject(i);rows.add(row.getString("start")+"-"+row.getString("end"));}
  Collections.sort(rows);
  return String.join("|",rows)+"/"+work.optString("workDays");
 }
 static synchronized JSONObject get(Context context,String token,JSONObject policy) {
  try {
   if(token.isEmpty()||policy.optJSONObject("work")==null)return null;
   JSONObject proof=Store.read(context,"attendance-proof");
   if(!proof.has("account")||proof.optBoolean("tombstone"))return null;
   long now=System.currentTimeMillis();
   long start=MainActivity.checkedPeriodStart(proof.getJSONObject("data"),policy,now);
   long elapsed=android.os.SystemClock.elapsedRealtime(),savedElapsed=proof.optLong("elapsedAt",-1);
   if(proof.optInt("schema")!=2||!accountKey(token).equals(proof.optString("account"))||!scheduleKey(policy).equals(proof.optString("schedule"))
      ||start==Long.MIN_VALUE||start!=proof.optLong("start",Long.MIN_VALUE)||now<proof.getLong("verifiedAt")||now-proof.getLong("verifiedAt")>MAX_AGE
      ||Math.abs((now-elapsed)-proof.optLong("bootAt",Long.MIN_VALUE))>60000
      ||(savedElapsed>=0&&elapsed>=savedElapsed&&Math.abs((now-proof.getLong("verifiedAt"))-(elapsed-savedElapsed))>60000)) {
    invalidate(context);return null;
   }
   return proof.getJSONObject("data");
  }catch(Exception ignored){return null;}
 }
 static synchronized void save(Context context,String token,JSONObject policy,JSONObject data,long version) {
  try {
   if(version!=revision)return;
   if(token.isEmpty()||policy.optJSONObject("work")==null)return;
   long now=System.currentTimeMillis();
   if(data.optBoolean("unavailable")||(data.has("cache")&&!validSignal(data,now))){invalidate(context);return;}
   long observedAt=data.has("cache")?java.time.Instant.parse(data.getJSONObject("cache").getString("observedAt")).toEpochMilli():0;
   JSONObject previous=Store.read(context,"attendance-proof");
   if(accountKey(token).equals(previous.optString("account"))&&observedAt>0&&observedAt<previous.optLong("observedAt"))return;
   if(!MainActivity.checkedInForPeriod(data,policy)){invalidate(context,observedAt);invalidated=false;return;}
   revision++; // Older reads cannot erase a successful check-in.
   invalidated=false;
   Store.save(context,"attendance-proof",new JSONObject().put("schema",2).put("account",accountKey(token)).put("schedule",scheduleKey(policy))
    .put("start",MainActivity.checkedPeriodStart(data,policy,now)).put("verifiedAt",now).put("elapsedAt",android.os.SystemClock.elapsedRealtime()).put("bootAt",now-android.os.SystemClock.elapsedRealtime())
    .put("observedAt",observedAt).put("data",data));
  }catch(Exception ignored){/* A cache failure must not turn a recorded check-in into an error. */}
 }
}
