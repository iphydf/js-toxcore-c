/* SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright © 2026 The TokTok team.
 */

#ifndef JS_TOXCORE_C_NATIVE_OBJECTS_H
#define JS_TOXCORE_C_NATIVE_OBJECTS_H

#include <tox/tox.h>
#include <tox/toxav.h>

#include <functional>
#include <optional>

#include "types.h"

namespace js {

struct Log_Message {
    Tox_Log_Level level;
    std::string file;
    std::uint32_t line;
    std::string func;
    std::string message;
};

struct Tox {
    static constexpr std::string_view name = "Tox";
    static constexpr std::size_t depth = 0;

    /** Log messages are passed to JavaScript at the end of the call. */
    std::vector<Log_Message> logs;
    std::weak_ptr<ToxAV> av;
    /* C++ destroys the last member first. `tox_kill` can still write to `logs`. */
    Owned<tox_kill> ptr;

    /** Use a Tox for the call. Returns false if there already is a different one. */
    static bool use(Call &c, napi_value object);
    static std::tuple<> read(Call &c, napi_value value);
};

struct ToxAV {
    static constexpr std::string_view name = "ToxAV";

    /** The Tox needs to live longer than the ToxAV. */
    std::shared_ptr<Tox> tox;
    /** Events since the last iteration. */
    std::vector<std::function<napi_value(Call &)>> events;
    Owned<toxav_kill> ptr;

    static std::tuple<> read(Call &c, napi_value value);
};

/** An object that doesn't belong to a Tox, such as a pass key. */
template <Literal Name, auto Free>
struct Object : Returned<Object<Name, Free>> {
    static constexpr std::string_view name = Name;

    Owned<Free> ptr;

    static auto read(const Call &c, napi_value value)
    {
        return std::tuple{alive(c, *unwrap<Object>(c, value))};
    }

    static napi_value make(const Call &c, typename Owned<Free>::pointer pointer)
    {
        Owned<Free> owned(pointer);
        const napi_value object = construct(c.env, Name);
        const auto data = std::make_shared<Object>();
        data->ptr = std::move(owned);
        wrap(c.env, object, Name, data);
        return object;
    }
};

/** Call a C function. The result is empty if it fails. */
template <auto F>
auto try_c(auto... args) -> std::optional<typename Fn<F>::Return>
{
    if constexpr (Fn<F>::has_error) {
        typename Fn<F>::Error error{};
        const auto result = F(args..., &error);
        return error == typename Fn<F>::Error{} ? std::optional(result) : std::nullopt;
    } else {
        return F(args...);
    }
}

/** The key of an object in C, which is a number or a byte array. */
template <class T>
struct Key {
    T value{};

    Key() = default;
    Key(T value)
        : value(value)
    {
    }

    template <auto Get>
    static std::optional<Key> get(auto... args)
    {
        return try_c<Get>(args...);
    }

    bool operator==(const Key &) const = default;
    static Key read(const Call &c, napi_value value)
    {
        return std::get<0>(Type<T>::read(c, value));
    }
    napi_value make(const Call &c) const { return Type<T>::make(c, value); }
};

template <std::size_t N>
struct Key<Fixed<N>> {
    std::array<std::uint8_t, N> value{};

    Key() = default;
    Key(const std::uint8_t *data) { std::copy_n(data, N, value.begin()); }

    template <auto Get>
    static std::optional<Key> get(auto... args)
    {
        Key key;
        const bool found = try_c<Get>(args..., key.value.data()).value_or(false);
        return found ? std::optional(key) : std::nullopt;
    }

    bool operator==(const Key &) const = default;
    static Key read(const Call &c, napi_value value)
    {
        return std::get<0>(Fixed<N>::read(c, value));
    }
    napi_value make(const Call &c) const { return Fixed<N>::make(c, value.data()); }
};

/**
 * Something with a number in toxcore, such as a friend. Toxcore can give the
 * number to something else, so we also keep a key.
 */
template <Literal Name, auto Get_Key, class C_Key, class Parent>
struct Handle {
    using Number = std::uint32_t;
    using Key = js::Key<C_Key>;

    /** How many numbers toxcore needs to find this. A parent's number comes first. */
    static constexpr std::size_t depth = Parent::depth + 1;
    using Numbers = std::array<Number, depth>;

    /** Toxcore never uses this number. All functions return a "not found" error for it. */
    static constexpr Number nothing = std::numeric_limits<Number>::max();

    /** Get the key that toxcore has for these numbers now. */
    static std::optional<Key> find(::Tox *tox, const Numbers &numbers)
    {
        return std::apply(
            [tox](auto... number) { return Key::template get<Get_Key>(tox, number...); }, numbers);
    }

    static Numbers read(Call &c, napi_value object)
    {
        if (!get<napi_instanceof>(c.env, object, get_class(c.env, Name))) {
            c.reject(cat("a ", Name));
        }

        /* These are private in TypeScript. Only the `open` function can access them. */
        const napi_value open = get_class(c.env, "open");
        const napi_value parts
            = get<napi_call_function>(c.env, open, open, std::size_t{1}, &object);
        const napi_value parent = get<napi_get_element>(c.env, parts, 0U);
        Numbers numbers;
        bool found = true;

        if constexpr (depth == 1) {
            found = Tox::use(c, parent);
        } else {
            std::ranges::copy(Parent::read(c, parent), numbers.begin());
        }

        std::tie(numbers.back()) = Type<Number>::read(c, get<napi_get_element>(c.env, parts, 1U));
        const Key key = Key::read(c, get<napi_get_element>(c.env, parts, 2U));

        if (!found || find(alive(c, *c.tox), numbers) != key) {
            numbers.back() = nothing;
        }

        return numbers;
    }

    static napi_value make(const Call &c, napi_value parent, Number number, const Key &key)
    {
        return construct(c.env, Name, parent, Type<Number>::make(c, number), key.make(c));
    }
};

}  // namespace js

#endif /* JS_TOXCORE_C_NATIVE_OBJECTS_H */
