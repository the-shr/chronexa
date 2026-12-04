package com.brandmacros.chronexa;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.security.KeyStore;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;
import android.util.AtomicFile;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FileNotFoundException;

final class Store {
 private static SecretKey cachedKey;
 private static final java.util.Map<String,String> encodedCache=new java.util.HashMap<>();
 private static final java.util.Map<String,JSONObject> decodedCache=new java.util.HashMap<>();
 static synchronized void save(Context c, String key, JSONObject value) throws Exception {
  String serialized=value.toString();
  if((decodedCache.containsKey(key)||c.getSharedPreferences("private",0).contains(key))&&serialized.equals(view(c,key).toString()))return;
  Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.ENCRYPT_MODE,key());
  String encoded=Base64.encodeToString(cipher.getIV(),Base64.NO_WRAP)+":"+Base64.encodeToString(cipher.doFinal(serialized.getBytes("UTF-8")),Base64.NO_WRAP);
  if(key.equals("timer")){
   AtomicFile file=timerFile(c);FileOutputStream out=null;
   try{out=file.startWrite();out.write(encoded.getBytes("UTF-8"));file.finishWrite(out);}catch(Exception e){if(out!=null)file.failWrite(out);throw e;}
  }else if(!c.getSharedPreferences("private",0).edit().putString(key,encoded).commit()) throw new Exception("Could not save tracking data");
  encodedCache.put(key,encoded);decodedCache.put(key,new JSONObject(value.toString()));
 }
 static synchronized JSONObject read(Context c,String name) throws Exception {
  return new JSONObject(view(c,name).toString());
 }
 // Callers of view must not modify the returned object. read returns an isolated copy.
 static synchronized JSONObject view(Context c,String name) throws Exception {
  if(name.equals("timer")&&decodedCache.containsKey(name))return decodedCache.get(name);
  String value=null;
  if(name.equals("timer")){try{value=new String(timerFile(c).readFully(),"UTF-8");}catch(FileNotFoundException missing){}}
  if(value==null)value=c.getSharedPreferences("private",0).getString(name,null); if(value==null)return new JSONObject();
  if(value.equals(encodedCache.get(name)))return decodedCache.get(name);
  String[] parts=value.split(":"); Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,Base64.decode(parts[0],Base64.NO_WRAP)));
  JSONObject result=new JSONObject(new String(cipher.doFinal(Base64.decode(parts[1],Base64.NO_WRAP)),"UTF-8"));
  encodedCache.put(name,value);decodedCache.put(name,result);return result;
 }
 private static AtomicFile timerFile(Context c){return new AtomicFile(new File(c.getFilesDir(),"timer-checkpoint"));}
 private static SecretKey key() throws Exception {
  if(cachedKey!=null)return cachedKey;
  KeyStore ks=KeyStore.getInstance("AndroidKeyStore"); ks.load(null);
  if(!ks.containsAlias("chronexa")){KeyGenerator g=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");g.init(new KeyGenParameterSpec.Builder("chronexa",KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());g.generateKey();}
  cachedKey=(SecretKey)ks.getKey("chronexa",null);
  return cachedKey;
 }
}
