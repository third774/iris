#define _GNU_SOURCE
#include <node_api.h>
#include <sys/socket.h>

// Only the kernel may supply a mailbox identity.
static napi_value peer(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg, result;
    int32_t fd;
    struct ucred cred;
    socklen_t len = sizeof cred;
    if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok ||
        argc != 1 || napi_get_value_int32(env, arg, &fd) != napi_ok || fd < 0 ||
        getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) != 0 ||
        len != sizeof cred || cred.uid == (uid_t)-1 ||
        napi_create_uint32(env, cred.uid, &result) != napi_ok) {
        napi_throw_error(env, NULL, "Peer identity unavailable");
        return NULL;
    }
    return result;
}
NAPI_MODULE_INIT() {
    (void)exports;
    napi_value fn;
    if (napi_create_function(env, "peerUid", NAPI_AUTO_LENGTH, peer, NULL, &fn) != napi_ok) return NULL;
    return fn;
}
