#ifndef REGIONAL_COMBAT_CORE_BRIDGE_H
#define REGIONAL_COMBAT_CORE_BRIDGE_H

#include <stdint.h>

/* Windows x64 decision ABI: usable by the external test host or statically
 * linked into the native adapter. It never reads or writes game memory itself.
 * Caller owns all input/output memory and must keep it valid throughout a call.
 * Null/count checks do not validate arbitrary addresses. No SEH pointer probing.
 * Arrays and UTF-8 strings are copied, never retained; strings are length-delimited.
 * Calls are serialized internally. Destroy every handle before FreeLibrary.
 * ABI v1 uses normal Windows x64 alignment (no pack pragma), not C++ types/bool.
 * Each top-level struct must set size=sizeof(struct), version=RC_ABI_VERSION.
 * enum constants have explicit values; ABI fields/returns use fixed-width integers.
 */
#if defined(_WIN32) && defined(RC_BRIDGE_BUILD)
#define RC_API __declspec(dllexport)
#elif defined(_WIN32) && !defined(RC_BRIDGE_DYNAMIC)
#define RC_API __declspec(dllimport)
#else
#define RC_API
#endif
#ifdef __cplusplus
extern "C" {
#endif

#define RC_ABI_VERSION 1u
#define RC_MAX_PROVINCES 1000000u
#define RC_MAX_EDGES 8000000u
#define RC_MAX_ENEMIES 1000000u
#define RC_MAX_TEXT_BYTES 4096u
typedef uint64_t RcHandle;
typedef int32_t RcResult;
enum { RC_OK=0, RC_INVALID_ARGUMENT=1, RC_ABI_MISMATCH=2, RC_INVALID_HANDLE=3,
       RC_INVALID_WORLD=4, RC_REJECTED=5, RC_BUFFER_TOO_SMALL=6,
       RC_OUT_OF_MEMORY=7, RC_INTERNAL_ERROR=8 };
enum { RC_ENABLE=1, RC_DISABLE=2, RC_TICK=3, RC_BEGIN_SETTINGS=4 };
enum { RC_SET_DRAFT_RADIUS=1, RC_APPLY_SETTINGS=2, RC_CANCEL_SETTINGS=3 };
enum { RC_MANUAL_COMMAND=1, RC_DEFEATED=2 };
enum { RC_ACCEPTED=1, RC_COMMAND_REJECTED=2 };
enum { RC_COMMAND_NONE=0, RC_COMMAND_MOVE=1, RC_COMMAND_STOP=2 };
enum { RC_DISABLED=0, RC_WAITING=1, RC_ATTACKING=2, RC_RECOVERING=3,
       RC_RETURNING=4, RC_CANNOT_RETURN=5, RC_ORDERS_BLOCKED=6, RC_PAUSED=7,
       RC_INVALID_SNAPSHOT=8, RC_SESSION_CHANGED=9, RC_AWAITING_COMMAND=10,
       RC_COMMAND_REJECTED_STATUS=11, RC_ROUTES_UNAVAILABLE=12 };
enum { RC_NOTIFICATION_NONE=0, RC_DISABLED_AFTER_DEFEAT=1 };
enum { RC_WORLD_COMPLETE=1, RC_WORLD_PAUSED=2, RC_ROUTES_PRESENT=4,
       RC_ROUTES_COMPLETE=8 };
enum { RC_ARMY_IN_BATTLE=1, RC_ARMY_RETREATING=2, RC_ARMY_MOVEMENT_LOCKED=4,
       RC_ARMY_CAN_ACCEPT_ORDERS=8 };
enum { RC_PROVINCE_OWNED=1, RC_PROVINCE_HOSTILE_OCCUPATION=2 };
enum { RC_ENEMY_VISIBLE=1, RC_ENEMY_ATTACKABLE=2 };

typedef struct RcArmyKey { uint64_t id, generation; } RcArmyKey;
typedef struct RcProvince { uint32_t id, flags; } RcProvince;
typedef struct RcEdge { uint32_t from, to; } RcEdge;
typedef struct RcEnemy { RcArmyKey key; uint32_t province, flags; } RcEnemy;
typedef struct RcRoute { uint32_t province; int32_t hops; } RcRoute;
typedef struct RcCreate {
    uint32_t size, version;
    RcArmyKey army;
} RcCreate;
typedef struct RcWorld {
    uint32_t size, version;
    const char* session_utf8;
    uint32_t session_bytes, flags;
    uint64_t snapshot_id;
    int64_t day;
    RcArmyKey army;
    uint32_t province, destination; /* destination=0 means no order. */
    uint32_t army_flags, province_count;
    const RcProvince* provinces;
    const RcEdge* range_edges; /* LAND/strait/access graph; ignore forts. */
    uint32_t edge_count, enemy_count;
    const RcEnemy* enemies;
    const RcRoute* routes; /* Native legal routes ONLY from actual army origin. */
    uint32_t route_count, route_context_bytes;
    const char* route_context_utf8;
    uint64_t routes_snapshot_id; /* Must match snapshot_id to permit movement. */
} RcWorld;
typedef struct RcDecision {
    uint32_t size, version;
    uint32_t command, destination;
    uint64_t sequence;
    uint32_t status, notification;
} RcDecision;
typedef struct RcConfiguration {
    uint32_t size, version;
    RcArmyKey army;
    uint32_t center;
    int32_t radius;
    uint32_t enabled, status;
} RcConfiguration;

RC_API RcResult rc_create(const RcCreate* input, RcHandle* output);
RC_API RcResult rc_destroy(RcHandle handle);
/* All world operations consume a complete snapshot. No simulation route fallback.
 * Invalid converted worlds disable the controller. Argument/ABI errors do not mutate it.
 * RC_OK means execution succeeded; inspect status/command for game-level outcome.
 * Missing/incomplete/stale route evidence yields RC_ROUTES_UNAVAILABLE, but preview works.
 */
RC_API RcResult rc_world(RcHandle handle, uint32_t operation, const RcWorld* world, RcDecision* output);
RC_API RcResult rc_ack(RcHandle handle, uint64_t sequence, uint32_t outcome);
RC_API RcResult rc_settings(RcHandle handle, uint32_t operation, int32_t radius);
/* Two-call pattern: buffer=NULL, capacity=0 returns needed and BUFFER_TOO_SMALL
 * for nonempty output. No partial buffer writes. Always pass nonnull needed.
 */
RC_API RcResult rc_preview(RcHandle handle, const RcWorld* world,
                          uint32_t* buffer, uint32_t capacity, uint32_t* needed);
/* Pure explicit-center geographic query. Never changes controller configuration,
 * even on invalid input. Same two-call buffer contract as rc_preview. */
RC_API RcResult rc_preview_from(RcHandle handle, const RcWorld* world,
                               uint32_t center, int32_t radius,
                               uint32_t* buffer, uint32_t capacity, uint32_t* needed);
RC_API RcResult rc_event(RcHandle handle, uint32_t event, RcDecision* output);
RC_API RcResult rc_configuration(RcHandle handle, RcConfiguration* output);
/* Bind a host-verified configuration to a fresh session snapshot. The host must
 * prove the same army/session UI origin, or exact save identity for disk restore.
 * Replaces transient decisions; do not call this for ordinary radius changes. */
RC_API RcResult rc_bind_configuration(RcHandle handle, const RcWorld* world,
                                      const RcConfiguration* configuration);

#ifdef __cplusplus
}
#endif
#endif
