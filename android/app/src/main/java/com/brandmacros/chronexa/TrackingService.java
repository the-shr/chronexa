package com.brandmacros.chronexa;

import android.app.*;
import android.os.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import java.io.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import org.json.*;

public class TrackingService extends Service {
 static volatile TrackingService instance;
 static final Object LOCK=new Object();
 static final java.util.concurrent.locks.ReentrantLock SYNC_LOCK=new java.util.concurrent.locks.ReentrantLock();
 static final java.util.concurrent.locks.ReentrantLock SESSION_SYNC_LOCK=new java.util.concurrent.locks.ReentrantLock();
 static final java.util.concurrent.atomic.AtomicBoolean syncQueued=new java.util.concurrent.atomic.AtomicBoolean();
 static final java.util.concurrent.atomic.AtomicBoolean sessionSyncQueued=new java.util.concurrent.atomic.AtomicBoolean();
 static final java.util.concurrent.ExecutorService network=Executors.newSingleThreadExecutor();
 static final java.util.concurrent.ExecutorService sessionNetwork=Executors.newSingleThreadExecutor();
 static final java.util.concurrent.ExecutorService policyNetwork=Executors.newSingleThreadExecutor();
 final Handler handler=new Handler(Looper.getMainLooper());
 JSONObject session; long elapsed; Capture capture; FloatingTimer floating; boolean running;String error="";long lastSync;
 long lastPolicyRefresh=-300000;
 final BroadcastReceiver screen=new BroadcastReceiver(){@Override public void onReceive(Context c,Intent intent){if(Intent.ACTION_USER_PRESENT.equals(intent.getAction())){if(!running){remind();if(floating!=null)floating.refresh();}}else pause("android-screen-locked");}};
 static String iso(long stamp){return java.time.Instant.ofEpochMilli(stamp).toString();}
 static String day(long stamp){return Instant.ofEpochMilli(stamp).atZone(ZoneId.of("Asia/Dhaka")).toLocalDate().toString();}
 static JSONArray dutySegments(Context c)throws Exception {
  JSONObject work=Store.view(c,"policy").optJSONObject("work");JSONArray segments=work==null?null:work.optJSONArray("segments");
  if(segments==null||segments.length()==0){segments=new JSONArray();segments.put(new JSONObject().put("start",work==null?"09:00":work.optString("officeStart","09:00")).put("end",work==null?"17:00":work.optString("officeEnd","17:00")));}
  return segments;
 }
 static String dutyDay(Context c,long stamp)throws Exception {return dutyDay(stamp,dutySegments(c));}
 static String dutyDay(long stamp,JSONArray segments)throws Exception {
  java.time.ZoneId zone=ZoneId.of("Asia/Dhaka");java.time.LocalDate date=Instant.ofEpochMilli(stamp).atZone(zone).toLocalDate();
  long midnight=date.atStartOfDay(zone).toInstant().toEpochMilli();
  for(int i=0;i<segments.length();i++){JSONObject row=segments.getJSONObject(i);int start=minute(row.getString("start")),end=minute(row.getString("end"));if(stamp>=midnight+start*60000L&&stamp<=midnight+(end<start?end+1440L:end)*60000L)return date.toString();}
  for(int i=0;i<segments.length();i++){JSONObject row=segments.getJSONObject(i);int start=minute(row.getString("start")),end=minute(row.getString("end"));if(end>=start)continue;long previousStart=midnight-86400000L+start*60000L,previousEnd=midnight+end*60000L;if(stamp>=previousStart&&stamp<=previousEnd+7200000L)return date.minusDays(1).toString();}
  return date.toString();
 }
 static int minute(String clock){String[] parts=clock.split(":");return Integer.parseInt(parts[0])*60+Integer.parseInt(parts[1]);}
 static boolean isRunning(){return instance!=null&&instance.running;}
 static int pending(Context c)throws Exception{ synchronized(LOCK){return Store.read(c,"queue").optJSONArray("sessions")==null?mediaCount(c):Store.read(c,"queue").getJSONArray("sessions").length()+mediaCount(c);}}
 static JSONArray localSessions(Context c)throws Exception{JSONArray saved=Store.view(c,"history").optJSONArray("sessions"),result=new JSONArray(),segments=dutySegments(c);java.util.Map<String,JSONObject> rows=new java.util.LinkedHashMap<>();String today=dutyDay(System.currentTimeMillis(),segments);if(saved!=null)for(int i=0;i<saved.length();i++){JSONObject row=saved.getJSONObject(i);if(dutyDay(Instant.parse(row.getString("startedAt")).toEpochMilli(),segments).equals(today))rows.put(row.getString("id"),row);}JSONObject current=isRunning()?instance.session:Store.view(c,"timer").optJSONObject("session");if(current!=null&&dutyDay(Instant.parse(current.getString("startedAt")).toEpochMilli(),segments).equals(today))rows.put(current.getString("id"),current);for(JSONObject row:rows.values())result.put(row);return result;}
 static long todaySeconds(Context c)throws Exception{java.util.Map<String,Long> totals=new java.util.HashMap<>();JSONObject cached=Store.view(c,"activity-today");if(dutyDay(c,System.currentTimeMillis()).equals(cached.optString("date"))){JSONArray rows=cached.optJSONArray("sessions");if(rows!=null)for(int i=0;i<rows.length();i++){JSONObject row=rows.getJSONObject(i);totals.put(row.getString("id"),row.optLong("seconds"));}}JSONArray local=localSessions(c);boolean idle=Store.view(c,"policy").optJSONObject("idle")!=null&&Store.view(c,"policy").getJSONObject("idle").optBoolean("countIdleAsWork");for(int i=0;i<local.length();i++){JSONObject row=local.getJSONObject(i);String id=row.getString("id");totals.put(id,row.optLong("activeSeconds")+(idle?row.optLong("idleSeconds"):0));}long seconds=0;for(long value:totals.values())seconds+=value;return seconds;}
 static int mediaCount(Context c){File[] files=new File(c.getFilesDir(),"outbox").listFiles((dir,name)->name.endsWith(".json"));return files==null?0:files.length;}
 static JSONObject status(Context c)throws Exception {synchronized(LOCK){JSONObject state=Store.read(c,"timer");if(!isRunning()&&state.optBoolean("running"))recover(c);state=Store.read(c,"timer");boolean floating=Store.read(c,"preferences").optBoolean("floating",true);return new JSONObject().put("attendanceUnavailable",AttendanceProof.invalidated).put("running",isRunning()).put("session",state.optJSONObject("session")).put("localSessions",localSessions(c)).put("floatingEnabled",floating).put("floatingVisible",instance!=null&&instance.floating!=null&&instance.floating.panel!=null).put("floatingPermissionGranted",android.provider.Settings.canDrawOverlays(c)).put("syncing",SYNC_LOCK.isLocked()).put("lastSyncedAt",Store.read(c,"sync-state").optString("lastSuccess")).put("syncError",Store.read(c,"sync-state").optString("error")).put("pending",pending(c)).put("reason",state.optString("reason")).put("error",instance==null?state.optString("error"):instance.error).put("capture",isRunning()&&instance.capture!=null).put("version",BuildConfig.VERSION_NAME);}}
 static void recover(Context c)throws Exception {synchronized(LOCK){JSONObject state=Store.read(c,"timer");JSONObject old=state.optJSONObject("session");if(state.optBoolean("running")&&old!=null){old.put("endedAt",state.optString("checkpoint",old.getString("startedAt"))).put("stopReason","android-interrupted");enqueue(c,old);state.put("running",false).put("reason","Tracking was interrupted. Tap Resume to continue.");Store.save(c,"timer",state);}}}
 static void enqueue(Context c,JSONObject row)throws Exception {synchronized(LOCK){JSONObject q=Store.read(c,"queue");JSONArray rows=q.optJSONArray("sessions");if(rows==null)rows=new JSONArray();JSONArray next=new JSONArray();for(int i=0;i<rows.length();i++)if(!rows.getJSONObject(i).getString("id").equals(row.getString("id")))next.put(rows.getJSONObject(i));next.put(new JSONObject(row.toString()));Store.save(c,"queue",new JSONObject().put("sessions",next));JSONObject history=Store.read(c,"history");JSONArray old=history.optJSONArray("sessions"),kept=new JSONArray();if(old!=null)for(int i=0;i<old.length();i++){JSONObject item=old.getJSONObject(i);if(!item.getString("id").equals(row.getString("id"))&&Instant.parse(item.getString("startedAt")).toEpochMilli()>System.currentTimeMillis()-32L*86400000)kept.put(item);}kept.put(new JSONObject(row.toString()));Store.save(c,"history",new JSONObject().put("sessions",kept));}SyncWorker.schedule(c);}
 static void sync(Context source){
  Context c=source.getApplicationContext();
  SyncWorker.schedule(c);
  // A large capture upload must not hold up the next timer checkpoint.
  if(SYNC_LOCK.isLocked()&&sessionSyncQueued.compareAndSet(false,true)){
   sessionNetwork.execute(()->{
    try{uploadSessions(c,SystemClock.elapsedRealtime()+30000);}
    catch(Exception e){Telemetry.health(c,"sync",Telemetry.code(e));}
    finally{sessionSyncQueued.set(false);}
   });
  }
  if(!syncQueued.compareAndSet(false,true))return;
  network.execute(()->{try{syncNow(c);}finally{syncQueued.set(false);}});
 }
 static void uploadSessions(Context c,long deadline)throws Exception{
  if(!SESSION_SYNC_LOCK.tryLock())return;
  try{
   String token=Store.read(c,"account").optString("token");if(token.isEmpty())return;
   JSONArray rows; synchronized(LOCK){rows=Store.read(c,"queue").optJSONArray("sessions");}
   if(rows==null||rows.length()==0)return;
   JSONArray batch=new JSONArray();for(int i=0;i<rows.length()&&i<32;i++)batch.put(rows.getJSONObject(i));
   JSONArray results=null;
   try{results=Api.json(c,"/api/agent/sessions/batch","POST",new JSONObject().put("sessions",batch)).getJSONArray("results");}
   catch(Api.Failure legacy){if(legacy.status!=404)throw legacy;}
   for(int i=0;i<batch.length()&&SystemClock.elapsedRealtime()<deadline;i++){
    if(!token.equals(Store.read(c,"account").optString("token")))return;
    JSONObject row=batch.getJSONObject(i);boolean ok=results==null;
    if(results==null)Api.json(c,"/api/agent/sessions","POST",row);
    else for(int n=0;n<results.length();n++){JSONObject result=results.getJSONObject(n);if(row.getString("id").equals(result.optString("id"))&&result.optBoolean("ok")){ok=true;break;}}
    if(!ok)continue;
    synchronized(LOCK){
     JSONArray current=Store.read(c,"queue").getJSONArray("sessions"),next=new JSONArray();
     for(int j=0;j<current.length();j++){JSONObject item=current.getJSONObject(j);if(!item.toString().equals(row.toString()))next.put(item);}
     Store.save(c,"queue",new JSONObject().put("sessions",next));
    }
   }
  }finally{SESSION_SYNC_LOCK.unlock();}
 }
 static boolean syncNow(Context source){Context c=source.getApplicationContext();if(!SYNC_LOCK.tryLock())return false;try{
  if(Store.read(c,"account").optString("token").isEmpty())return true;
  long deadline=SystemClock.elapsedRealtime()+90000;
  uploadSessions(c,deadline);
  File dir=new File(c.getFilesDir(),"outbox");File[] metaFiles=dir.listFiles((d,n)->n.endsWith(".json"));int captures=0;
  if(metaFiles!=null)for(File metaFile:metaFiles){if(captures++>=8||SystemClock.elapsedRealtime()>=deadline)break;JSONObject meta=new JSONObject(new String(read(metaFile),"UTF-8"));File file=new File(dir,meta.getString("id")+meta.getString("extension"));String component=meta.getString("mime").equals("image/jpeg")?"screenshotUpload":"recordingUpload";try{Api.upload(c,meta.getString("path"),file,meta,meta.getString("mime"));Telemetry.health(c,component,null);}catch(Exception e){Telemetry.health(c,component,Telemetry.code(e));throw e;}metaFile.delete();file.delete();}
  String previousError=Store.read(c,"sync-state").optString("error");if(instance!=null&&(instance.error.equals(previousError)||instance.error.startsWith("Sync pending.")))instance.error="";synchronized(LOCK){JSONObject timer=Store.read(c,"timer");String timerError=timer.optString("error");if(!timerError.isEmpty()&&(timerError.equals(previousError)||timerError.startsWith("Sync pending."))){timer.put("error","");Store.save(c,"timer",timer);}}Store.save(c,"sync-state",new JSONObject().put("lastSuccess",iso(System.currentTimeMillis())).put("error",""));Telemetry.health(c,"sync",null);Telemetry.report(c,true);
  return pending(c)==0;
 }catch(Exception e){String message=e instanceof Api.Failure?e.getMessage():"Offline. Pending data will sync automatically when a connection is available.";if(instance!=null)instance.error=message;try{JSONObject state=Store.read(c,"sync-state");state.put("error",message);Store.save(c,"sync-state",state);}catch(Exception ignored){}Telemetry.health(c,"sync",Telemetry.code(e));Telemetry.report(c,false);return false;
 }finally{SYNC_LOCK.unlock();}}
 static byte[] read(File file)throws Exception{try(InputStream in=new FileInputStream(file);ByteArrayOutputStream out=new ByteArrayOutputStream()){copy(in,out);return out.toByteArray();}}
 static void copy(InputStream in,OutputStream out)throws IOException{byte[] buf=new byte[65536];int n;while((n=in.read(buf))!=-1)out.write(buf,0,n);}
 @Override public void onCreate(){super.onCreate();instance=this;floating=new FloatingTimer(this);getSystemService(NotificationManager.class).createNotificationChannel(new NotificationChannel("tracking","Work tracking",NotificationManager.IMPORTANCE_LOW));getSystemService(NotificationManager.class).createNotificationChannel(new NotificationChannel("resume","Resume reminders",NotificationManager.IMPORTANCE_HIGH));IntentFilter filter=new IntentFilter(Intent.ACTION_SCREEN_OFF);filter.addAction(Intent.ACTION_USER_PRESENT);registerReceiver(screen,filter);}
 @Override public int onStartCommand(Intent intent,int flags,int startId){if(intent==null){stopSelf();return START_NOT_STICKY;}if("stop".equals(intent.getAction())){stopTracking();return START_NOT_STICKY;}if("pause".equals(intent.getAction())){pause("manual");return START_NOT_STICKY;}
  try{if(running)return START_NOT_STICKY;getSystemService(NotificationManager.class).cancel(2);recover(this);JSONObject task=new JSONObject(intent.getStringExtra("task"));Intent permission=intent.getParcelableExtra("permission");
   int type=ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE;if(permission!=null)type|=ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION;
   if(Build.VERSION.SDK_INT>=34)startForeground(1,notification(),type);else startForeground(1,notification());
   synchronized(LOCK){session=newSession(task,System.currentTimeMillis());running=true;elapsed=SystemClock.elapsedRealtime();lastSync=elapsed;checkpoint();enqueue(this,session);}
   handler.removeCallbacks(pausedPulse);floating.newSession();if(permission!=null){capture=new Capture(this,intent.getIntExtra("result",-1),permission);capture.start();}
   handler.postDelayed(tick,1000);
  }catch(Exception e){error="Tracking could not start. Reopen Chronexa and grant screen-sharing permission.";pause("android-capture-error");}return START_NOT_STICKY;
 }
 JSONObject newSession(JSONObject task,long now)throws Exception{return new JSONObject().put("id",UUID.randomUUID().toString()).put("startedAt",iso(now)).put("activeSeconds",0).put("idleSeconds",0).put("taskId",task.optString("taskId","")).put("taskNote",task.optString("taskNote","General work")).put("screenshotCount",0);}
 final Runnable tick=new Runnable(){public void run(){if(!running)return;if(!getSystemService(android.os.PowerManager.class).isInteractive()||getSystemService(android.app.KeyguardManager.class).isKeyguardLocked()){pause("android-screen-locked");return;}try{checkpoint();floating.refresh();if(capture!=null){try{capture.tick();}catch(Exception captureError){Telemetry.health(TrackingService.this,"recording",captureError instanceof IOException?"DISK_FULL":"ENCODER_FAILED");error="Screen capture failed. Tracking paused; reopen Chronexa and try again.";pause("android-capture-error");return;}}if(SystemClock.elapsedRealtime()-lastSync>=60000){lastSync=SystemClock.elapsedRealtime();enqueue(TrackingService.this,session);sync(TrackingService.this);refreshPolicy();getSystemService(NotificationManager.class).notify(1,notification());}}catch(Exception e){error="Could not save tracking time. Tracking paused.";pause("android-storage-error");}if(running)handler.postDelayed(this,1000);}};
 void checkpoint()throws Exception{synchronized(LOCK){long now=System.currentTimeMillis();long current=SystemClock.elapsedRealtime();long delta=Math.max(0,(current-elapsed)/1000);elapsed+=delta*1000;
   long boundary=Instant.parse(session.getString("startedAt")).atZone(ZoneId.of("Asia/Dhaka")).toLocalDate().plusDays(1).atStartOfDay(ZoneId.of("Asia/Dhaka")).toInstant().toEpochMilli();
   if(now>=boundary){long before=Math.min(delta,Math.max(0,(boundary-(now-delta*1000))/1000));session.put("activeSeconds",session.optLong("activeSeconds")+before).put("endedAt",iso(boundary)).put("stopReason","day-boundary");enqueue(this,session);JSONObject task=session;session=newSession(task,boundary);delta-=before;}
   session.put("activeSeconds",Math.min(86400,session.optLong("activeSeconds")+delta));Store.save(this,"timer",new JSONObject().put("running",true).put("session",session).put("checkpoint",iso(now)).put("reason","").put("error",error));}}
 void refreshPolicy(){long now=SystemClock.elapsedRealtime();if(now-lastPolicyRefresh<300000)return;lastPolicyRefresh=now;policyNetwork.execute(()->{try{String accountToken=Store.read(this,"account").optString("token");JSONObject fresh=Store.view(this,"policy-fresh");long age=SystemClock.elapsedRealtime()-fresh.optLong("at");if(accountToken.equals(fresh.optString("token"))&&age>=0&&age<240000)return;JSONObject policy=Api.json(this,"/api/agent/policy","GET",null);if(!accountToken.equals(Store.read(this,"account").optString("token")))return;Store.save(this,"policy",policy);AttendanceProof.get(this,accountToken,policy);Telemetry.health(this,"policy",null);handler.post(()->{if(running&&capture==null&&(policy.optJSONObject("screenshots").optBoolean("enabled")||policy.optJSONObject("recording").optBoolean("enabled")))pause("android-permission-needed");});}catch(Exception e){if(e instanceof Api.Failure&&(((Api.Failure)e).status==426||((Api.Failure)e).status==401)){handler.post(()->pause("android-account-or-update-required"));}}});}
 void pause(String reason){if(!running){stopSelf();return;}try{checkpoint();}catch(Exception ignored){}handler.removeCallbacks(tick);if(capture!=null){Capture old=capture;capture=null;old.close();}running=false;floating.setExpanded(false);try{synchronized(LOCK){session.put("endedAt",iso(System.currentTimeMillis())).put("stopReason",reason);enqueue(this,session);Store.save(this,"timer",new JSONObject().put("running",false).put("session",session).put("error",error).put("reason",reason));}}catch(Exception e){error="Could not save the last checkpoint.";}sync(this);if(reason.equals("manual")||reason.equals("android-screen-locked")){if(Build.VERSION.SDK_INT>=34)startForeground(1,pausedNotification(),ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);else startForeground(1,pausedNotification());floating.refresh();handler.removeCallbacks(pausedPulse);handler.postDelayed(pausedPulse,1000);}else{if(!reason.equals("manual-stop"))remind();floating.close();stopTrackingWindow();}}
 final Runnable pausedPulse=new Runnable(){public void run(){if(running)return;if(floating!=null)floating.refresh();handler.postDelayed(this,1000);}};
 Notification pausedNotification(){return new Notification.Builder(this,"tracking").setSmallIcon(android.R.drawable.ic_lock_idle_alarm).setContentTitle("Chronexa · Tracking paused").setContentText("No screen capture. Tap to resume your work timer.").setContentIntent(PendingIntent.getActivity(this,3,new Intent(this,MainActivity.class).putExtra("resumeFromOverlay",true),PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE)).setOngoing(true).build();}
 void openResume(){startActivity(new Intent(this,MainActivity.class).putExtra("resumeFromOverlay",true).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK|Intent.FLAG_ACTIVITY_SINGLE_TOP));}
 void stopTracking(){if(running){pause("manual-stop");return;}try{JSONObject state=Store.read(this,"timer");state.put("reason","manual-stop");Store.save(this,"timer",state);}catch(Exception ignored){}if(floating!=null)floating.close();stopTrackingWindow();}
 void stopTrackingWindow(){handler.removeCallbacks(pausedPulse);stopForeground(STOP_FOREGROUND_REMOVE);stopSelf();}

 void remind(){PendingIntent open=PendingIntent.getActivity(this,2,new Intent(this,MainActivity.class),PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);getSystemService(NotificationManager.class).notify(2,new Notification.Builder(this,"resume").setSmallIcon(android.R.drawable.ic_lock_idle_alarm).setContentTitle("Welcome back · Tracking is paused").setContentText("Tap to open Chronexa and resume your work timer.").setContentIntent(open).setAutoCancel(true).build());}
 Notification notification(){Intent open=new Intent(this,MainActivity.class);PendingIntent content=PendingIntent.getActivity(this,0,open,PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);PendingIntent pause=PendingIntent.getService(this,1,new Intent(this,TrackingService.class).setAction("pause"),PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);return new Notification.Builder(this,"tracking").setSmallIcon(android.R.drawable.ic_lock_idle_alarm).setContentTitle("Chronexa · Tracking work").setContentText("Screen sharing follows your team policy. Tap to view; Pause to stop.").setContentIntent(content).setOngoing(true).addAction(new Notification.Action.Builder(null,"Pause",pause).build()).build();}
 @Override public IBinder onBind(Intent intent){return null;}
 @Override public void onDestroy(){if(running)pause("android-service-stopped");handler.removeCallbacksAndMessages(null);if(floating!=null)floating.close();try{unregisterReceiver(screen);}catch(Exception ignored){}instance=null;super.onDestroy();}
}
