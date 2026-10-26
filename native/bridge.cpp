#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <intrin.h>
#include <cstdint>
#include <array>
#include <utility>
using Word=uintptr_t;
struct HookFrame { Word args[12]; Word result; Word return_address; Word slot; Word fault; };
using Callback=void(*)(HookFrame*);
struct Slot { Word original; Callback before; Callback after; };
static Slot slots[48]{};
template<size_t> using Arg=Word;

// Only verified Win64 integer/pointer argument and scalar/void-return ABIs are
// supported. No Rust frame remains on the stack while the original game runs:
// engine SEH/C++ exceptions retain their normal native unwinding semantics.
template<size_t S, size_t... I> struct Observer {
    __declspec(noinline) static Word call(Arg<I>... args) {
        HookFrame frame{{args...},0,reinterpret_cast<Word>(_ReturnAddress()),S,0};
        if(slots[S].before) slots[S].before(&frame);
        using Function=Word(*)(Arg<I>...);
        __try {
            frame.result=reinterpret_cast<Function>(slots[S].original)(frame.args[I]...);
        } __finally {
            if(AbnormalTermination()) { frame.fault=1; frame.result=~Word(0); }
            if(slots[S].after) slots[S].after(&frame);
        }
        return frame.result;
    }
};
template<size_t S,size_t... I> Word observer(std::index_sequence<I...>) { return reinterpret_cast<Word>(&Observer<S,I...>::call); }
template<size_t S> Word select_arity(unsigned argc) {
#define CASE(N) case N: return observer<S>(std::make_index_sequence<N>{})
    switch(argc) { CASE(0);CASE(1);CASE(2);CASE(3);CASE(4);CASE(5);CASE(6);CASE(7);CASE(8);CASE(9);CASE(10);CASE(11);CASE(12);default:return 0; }
#undef CASE
}
template<size_t...S> auto selectors(std::index_sequence<S...>) { return std::array<Word(*)(unsigned),sizeof...(S)>{&select_arity<S>...}; }
extern "C" Word rc_observer_thunk(unsigned slot,unsigned argc) {
    static const auto table=selectors(std::make_index_sequence<48>{});
    return slot<48?table[slot](argc):0;
}
extern "C" void rc_observer_setup(unsigned slot,Word original,Callback before,Callback after) { if(slot<48) slots[slot]={original,before,after}; }

template<size_t...I> Word invoke(Word target,const Word* args,std::index_sequence<I...>) {
    using Function=Word(*)(Arg<I>...);
    return reinterpret_cast<Function>(target)(args[I]...);
}
extern "C" unsigned rc_native_call(Word target,const Word* args,unsigned count,Word* result) {
    if(!target||!result||count>12) return ERROR_INVALID_PARAMETER;
    __try {
#define CASE(N) case N: *result=invoke(target,args,std::make_index_sequence<N>{}); break
        switch(count) { CASE(0);CASE(1);CASE(2);CASE(3);CASE(4);CASE(5);CASE(6);CASE(7);CASE(8);CASE(9);CASE(10);CASE(11);CASE(12); }
#undef CASE
        return 0;
    } __except(EXCEPTION_EXECUTE_HANDLER) { return GetExceptionCode(); }
}
extern "C" __declspec(noinline) Word rc_test_access_violation() { return *reinterpret_cast<volatile Word*>(1); }
