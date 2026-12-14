# Node-API addons built alongside the runtime library via our nitro-ui-runtime
# patch. Each shared library name matches the addon specifier (for example,
# js-toxcore-c/build/Release/toxcore.node becomes libjs-toxcore-c--toxcore.so).
# Gradle will build all targets listed in nitroUINodeAddons in gradle.properties.

set(JS_TOXCORE_C "${CMAKE_CURRENT_LIST_DIR}/../node_modules/js-toxcore-c")
file(GLOB JS_TOXCORE_C_SOURCES CONFIGURE_DEPENDS "${JS_TOXCORE_C}/native/*.cc")
add_library(js-toxcore-c--toxcore SHARED ${JS_TOXCORE_C_SOURCES})
target_compile_definitions(js-toxcore-c--toxcore PRIVATE NAPI_VERSION=8)
target_compile_options(js-toxcore-c--toxcore PRIVATE -std=c++20 -fexceptions -Wall -Wextra -Werror)

if(DEFINED BAZEL_ADDON_LIBS)
  target_include_directories(js-toxcore-c--toxcore PRIVATE
    ${BAZEL_ADDON_INCLUDES} "${NITRO_HERMES}/hermes/include/hermes/napi")
  # We link against hermesvm because libhermesvm.so provides the napi_* symbols.
  target_link_libraries(js-toxcore-c--toxcore PRIVATE hermesvm ${BAZEL_ADDON_LIBS} m)
else()
  # This points to the static toxcore library for the current ABI (under TOXCORE_ANDROID/ABI).
  set(TOXCORE_PREFIX "$ENV{TOXCORE_ANDROID}/${ANDROID_ABI}")
  if(NOT EXISTS "${TOXCORE_PREFIX}/lib/libtoxcore.a")
    message(FATAL_ERROR "There is no toxcore in ${TOXCORE_PREFIX}: run in android/shell.nix, or set TOXCORE_ANDROID.")
  endif()
  target_include_directories(js-toxcore-c--toxcore PRIVATE
    "${TOXCORE_PREFIX}/include" "${NITRO_HERMES}/hermes/include/hermes/napi")
  target_link_libraries(js-toxcore-c--toxcore PRIVATE hermesvm
    "${TOXCORE_PREFIX}/lib/libtoxcore.a" "${TOXCORE_PREFIX}/lib/libsodium.a"
    "${TOXCORE_PREFIX}/lib/libopus.a" "${TOXCORE_PREFIX}/lib/libvpx.a" m)
endif()
