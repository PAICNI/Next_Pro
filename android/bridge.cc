#include <jni.h>
#include <node.h>
#include <string>
#include <vector>

static JavaVM* vm;
static jobject activity;
static jmethodID invokeLocal;

static void Invoke(const v8::FunctionCallbackInfo<v8::Value>& args) {
  auto* isolate = args.GetIsolate();
  JNIEnv* env = nullptr;
  bool attached = vm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) == JNI_EDETACHED;
  if (attached && vm->AttachCurrentThread(&env, nullptr) != JNI_OK) return;
  if (!env) return;
  v8::String::Value operation(isolate, args[0]);
  v8::String::Value input(isolate, args[1]);
  jstring method = env->NewString(*operation, operation.length());
  jstring data = env->NewString(*input, input.length());
  auto reply = static_cast<jstring>(env->CallObjectMethod(activity, invokeLocal, method, data));
  if (reply) {
    const jchar* chars = env->GetStringChars(reply, nullptr);
    auto value = v8::String::NewFromTwoByte(isolate, chars, v8::NewStringType::kNormal, env->GetStringLength(reply));
    env->ReleaseStringChars(reply, chars);
    env->DeleteLocalRef(reply);
    args.GetReturnValue().Set(value.ToLocalChecked());
  }
  env->DeleteLocalRef(method);
  env->DeleteLocalRef(data);
  if (attached) vm->DetachCurrentThread();
}

static void Register(v8::Local<v8::Object> exports, v8::Local<v8::Value>,
                     v8::Local<v8::Context> context, void*) {
  NODE_SET_METHOD(exports, "invoke", Invoke);
}
NODE_MODULE_LINKED(nextpro_android, Register)

extern "C" JNIEXPORT jint JNICALL
Java_com_nextpro_client_MainActivity_runNode(JNIEnv* env, jobject self, jobjectArray parameters) {
  env->GetJavaVM(&vm);
  activity = env->NewGlobalRef(self);
  invokeLocal = env->GetMethodID(env->GetObjectClass(self), "invokeLocal", "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;");
  std::vector<std::string> storage;
  int count = env->GetArrayLength(parameters);
  storage.reserve(count);
  for (int i = 0; i < count; ++i) {
    auto argument = static_cast<jstring>(env->GetObjectArrayElement(parameters, i));
    const char* chars = env->GetStringUTFChars(argument, nullptr);
    storage.emplace_back(chars);
    env->ReleaseStringUTFChars(argument, chars);
    env->DeleteLocalRef(argument);
  }
  std::vector<char*> argv;
  for (auto& value : storage) argv.push_back(value.data());
  argv.push_back(nullptr);
  const int result = node::Start(count, argv.data());
  env->DeleteGlobalRef(activity);
  return result;
}
